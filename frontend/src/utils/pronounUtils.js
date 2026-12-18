/**
 * Canonical Khmer Relationship & Pronoun Matrix constants and helpers.
 * Matches backend shared contract:
 * - seriesMeta.glossary.relationships: Array<{
 *     id?: string,
 *     from: string,
 *     to: string,
 *     relationshipType: RelationshipType,
 *     selfKh: string,
 *     otherKh: string,
 *     reverseSelfKh?: string,
 *     reverseOtherKh?: string,
 *     notes?: string
 *   }>
 * - Segment optional fields: addressee, relationshipType, pronounPair ({ self, other })
 */

export const RELATIONSHIP_TYPES = [
  { value: 'couple', labelKh: 'ប្ដី-ប្រពន្ធ / សង្សារ', shortKh: 'គូស្នេហ៍' },
  { value: 'parent_child', labelKh: 'កូន-ប៉ាម៉ាក់', shortKh: 'កូន-ប៉ាម៉ាក់' },
  { value: 'grandparent_grandchild', labelKh: 'ចៅ-លោកតា/យាយ', shortKh: 'ចៅ-តាយាយ' },
  { value: 'sibling', labelKh: 'បង-ប្អូន', shortKh: 'បង-ប្អូន' },
  { value: 'boss_staff', labelKh: 'មេ-កូនចៅ', shortKh: 'មេ-កូនចៅ' },
  { value: 'friend', labelKh: 'មិត្តភក្ដិ', shortKh: 'មិត្តភក្ដិ' },
  { value: 'enemy', labelKh: 'សត្រូវ / ឈ្លោះ', shortKh: 'សត្រូវ/ឈ្លោះ' },
  { value: 'stranger', labelKh: 'អ្នកដទៃ / ទូទៅ', shortKh: 'ទូទៅ' },
  { value: 'self_monologue', labelKh: 'និយាយក្នុងចិត្ត', shortKh: 'ក្នុងចិត្ត' },
];

export const RELATIONSHIP_QUICK_PRESETS = [
  {
    key: 'couple',
    label: 'ប្ដី-ប្រពន្ធ/សង្សារ',
    relationshipType: 'couple',
    selfKh: 'អូន',
    otherKh: 'បង',
    reverseSelfKh: 'បង',
    reverseOtherKh: 'អូន',
  },
  {
    key: 'parent_child',
    label: 'កូន-ប៉ាម៉ាក់',
    relationshipType: 'parent_child',
    selfKh: 'កូន',
    otherKh: 'ប៉ា-ម៉ាក់',
    reverseSelfKh: 'ប៉ា-ម៉ាក់',
    reverseOtherKh: 'កូន',
  },
  {
    key: 'grandparent_grandchild',
    label: 'ចៅ-លោកតា/យាយ',
    relationshipType: 'grandparent_grandchild',
    selfKh: 'ចៅ',
    otherKh: 'លោកតា',
    reverseSelfKh: 'តា',
    reverseOtherKh: 'ចៅ',
  },
  {
    key: 'sibling',
    label: 'បង-ប្អូន',
    relationshipType: 'sibling',
    selfKh: 'អូន',
    otherKh: 'បង',
    reverseSelfKh: 'បង',
    reverseOtherKh: 'អូន',
  },
  {
    key: 'boss_staff',
    label: 'មេ-កូនចៅ',
    relationshipType: 'boss_staff',
    selfKh: 'ខ្ញុំ',
    otherKh: 'លោកប្រធាន',
    reverseSelfKh: 'ខ្ញុំ',
    reverseOtherKh: 'អ្នក',
  },
  {
    key: 'enemy',
    label: 'សត្រូវ/ឈ្លោះ',
    relationshipType: 'enemy',
    selfKh: 'អញ',
    otherKh: 'ឯង',
    reverseSelfKh: 'អញ',
    reverseOtherKh: 'ឯង',
  },
];

const RELATIONSHIP_LABEL_MAP = new Map(
  RELATIONSHIP_TYPES.map((item) => [item.value, item.shortKh])
);

export function getRelationshipTypeLabel(relationshipType) {
  const key = String(relationshipType || '').trim();
  return RELATIONSHIP_LABEL_MAP.get(key) || key || '';
}

/**
 * Normalize a single relationship row to the canonical schema.
 */
export function normalizeRelationshipEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const from = String(raw.from || '').trim();
  const to = String(raw.to || '').trim();
  const selfKh = String(raw.selfKh || '').trim();
  const otherKh = String(raw.otherKh || '').trim();
  if (!from || !to) return null;

  const validTypes = new Set(RELATIONSHIP_TYPES.map((t) => t.value));
  const rawType = String(raw.relationshipType || '').trim();
  const relationshipType = validTypes.has(rawType) ? rawType : 'stranger';

  const entry = {
    id: String(raw.id || `rel_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
    from,
    to,
    relationshipType,
    selfKh: selfKh || 'ខ្ញុំ',
    otherKh: otherKh || 'អ្នក',
  };

  const reverseSelfKh = String(raw.reverseSelfKh || '').trim();
  const reverseOtherKh = String(raw.reverseOtherKh || '').trim();
  const notes = String(raw.notes || '').trim();
  if (reverseSelfKh) entry.reverseSelfKh = reverseSelfKh;
  if (reverseOtherKh) entry.reverseOtherKh = reverseOtherKh;
  if (notes) entry.notes = notes;
  return entry;
}

/**
 * Build a concise, non-intrusive display pill for a segment's addressee & pronounPair.
 * Returns null if the segment has neither addressee nor pronounPair.
 */
export function getSegmentPronounBadgeInfo(seg) {
  if (!seg || typeof seg !== 'object') return null;
  const addressee = String(seg.addressee || '').trim();
  const relType = String(seg.relationshipType || '').trim();
  const pair = seg.pronounPair && typeof seg.pronounPair === 'object' ? seg.pronounPair : null;
  const selfP = String(pair?.self || '').trim();
  const otherP = String(pair?.other || '').trim();
  const pairText = selfP && otherP ? `${selfP}/${otherP}` : (selfP || otherP || '');

  if (!addressee && !pairText) return null;

  const parts = [];
  if (addressee) parts.push(`→ ${addressee}`);
  if (pairText) parts.push(pairText);
  const label = parts.join(' · ');

  const relLabel = relType ? getRelationshipTypeLabel(relType) : '';
  const tooltipParts = [];
  if (addressee) tooltipParts.push(`និយាយទៅកាន់: ${addressee}`);
  if (pairText) tooltipParts.push(`សព្វនាម: ${pairText}`);
  if (relLabel) tooltipParts.push(`ទំនាក់ទំនង: ${relLabel} (${relType})`);

  return {
    label,
    tooltip: tooltipParts.join(' • '),
    addressee,
    pairText,
    relationshipType: relType,
  };
}
