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
  { value: 'sibling', labelKh: 'បង-ប្អូន', shortKh: 'បង-ប្អូន' },
  { value: 'boss_staff', labelKh: 'មេ-កូនចៅ', shortKh: 'មេ-កូនចៅ' },
  { value: 'friend', labelKh: 'មិត្តភក្ដិ', shortKh: 'មិត្តភក្ដិ' },
  { value: 'enemy', labelKh: 'សត្រូវ / ឈ្លោះ', shortKh: 'សត្រូវ/ឈ្លោះ' },
  { value: 'stranger', labelKh: 'អ្នកដទៃ / ទូទៅ', shortKh: 'ទូទៅ' },
  { value: 'self_monologue', labelKh: 'និយាយក្នុងចិត្ត', shortKh: 'ក្នុងចិត្ត' },
];

const LEGACY_RELATIONSHIP_TYPES = new Set(['grandparent_grandchild']);

const GRANDPARENT_ADDRESS_RE = /(?:លោកយាយ|លោកតា|(?<!កូន)ចៅ(?!ហ្វាយ))/;

export function isGrandparentSpeakerLabel(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return /^(?:លោកយាយ|លោកតា|យាយ|តា)$/.test(s);
}

export function isBlockedGrandparentPronounMeta(seg) {
  if (!seg || typeof seg !== 'object') return false;
  const relType = String(seg.relationshipType || '').trim();
  if (relType === 'grandparent_grandchild') return true;
  const addressee = String(seg.addressee || '').trim();
  const pair = seg.pronounPair && typeof seg.pronounPair === 'object' ? seg.pronounPair : null;
  const selfP = String(pair?.self || '').trim();
  const otherP = String(pair?.other || '').trim();
  return (
    GRANDPARENT_ADDRESS_RE.test(addressee) ||
    GRANDPARENT_ADDRESS_RE.test(selfP) ||
    GRANDPARENT_ADDRESS_RE.test(otherP)
  );
}

export function stripBlockedGrandparentPronounMeta(seg) {
  if (!seg || typeof seg !== 'object' || !isBlockedGrandparentPronounMeta(seg)) return seg;
  const next = { ...seg };
  delete next.addressee;
  delete next.relationshipType;
  delete next.pronounPair;
  return next;
}

export const RELATIONSHIP_QUICK_PRESETS = [
  {
    key: 'couple',
    label: 'ប្ដី-ប្រពន្ធ/សង្សារ (បង-អូន)',
    relationshipType: 'couple',
    selfKh: 'អូន',
    otherKh: 'បង',
    reverseSelfKh: 'បង',
    reverseOtherKh: 'អូន',
  },
  {
    key: 'parent_child_mom',
    label: 'កូន ↔ ម៉ាក់',
    relationshipType: 'parent_child',
    selfKh: 'កូន',
    otherKh: 'ម៉ាក់',
    reverseSelfKh: 'ម៉ាក់',
    reverseOtherKh: 'កូន',
  },
  {
    key: 'parent_child_dad',
    label: 'កូន ↔ ប៉ា',
    relationshipType: 'parent_child',
    selfKh: 'កូន',
    otherKh: 'ប៉ា',
    reverseSelfKh: 'ប៉ា',
    reverseOtherKh: 'កូន',
  },
  {
    key: 'sibling',
    label: 'បង-ប្អូន (បង-អូន)',
    relationshipType: 'sibling',
    selfKh: 'អូន',
    otherKh: 'បង',
    reverseSelfKh: 'បង',
    reverseOtherKh: 'អូន',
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

  const validTypes = new Set([...RELATIONSHIP_TYPES.map((t) => t.value), ...LEGACY_RELATIONSHIP_TYPES]);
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
 * Pronoun/relationship badge pills are permanently disabled in Studio UI.
 * Always returns null so no `→ ... · ...` pill renders on segments.
 */
export function getSegmentPronounBadgeInfo() {
  return null;
}
