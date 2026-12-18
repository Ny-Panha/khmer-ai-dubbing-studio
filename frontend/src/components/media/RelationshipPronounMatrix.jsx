import React, { useState, useMemo } from 'react';
import { Plus, Trash2, Edit2, Check, X, ArrowRight, Users, Sparkles } from 'lucide-react';
import {
  RELATIONSHIP_TYPES,
  RELATIONSHIP_QUICK_PRESETS,
  getRelationshipTypeLabel,
  normalizeRelationshipEntry,
} from '../../utils/pronounUtils';

const EMPTY_FORM = {
  id: '',
  from: '',
  to: '',
  relationshipType: 'couple',
  selfKh: 'អូន',
  otherKh: 'បង',
  reverseSelfKh: 'បង',
  reverseOtherKh: 'អូន',
  notes: '',
};

export default function RelationshipPronounMatrix({
  relationships = [],
  characters = [],
  onSaveRelationships = null,
}) {
  const safeList = Array.isArray(relationships) ? relationships : [];
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingIndex, setEditingIndex] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [showReverse, setShowReverse] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState(null);

  const characterSuggestions = useMemo(() => {
    const names = new Set();
    (Array.isArray(characters) ? characters : []).forEach((ch) => {
      const k = String(ch?.khmerName || '').trim();
      const n = String(ch?.name || '').trim();
      if (k) names.add(k);
      if (n && n !== k) names.add(n);
    });
    return Array.from(names);
  }, [characters]);

  const openAddForm = () => {
    setEditingIndex(null);
    setForm(EMPTY_FORM);
    setShowReverse(false);
    setFormError(null);
    setIsFormOpen(true);
  };

  const openEditForm = (row, idx) => {
    setEditingIndex(idx);
    setForm({
      id: row.id || '',
      from: row.from || '',
      to: row.to || '',
      relationshipType: row.relationshipType || 'couple',
      selfKh: row.selfKh || '',
      otherKh: row.otherKh || '',
      reverseSelfKh: row.reverseSelfKh || '',
      reverseOtherKh: row.reverseOtherKh || '',
      notes: row.notes || '',
    });
    setShowReverse(Boolean(row.reverseSelfKh || row.reverseOtherKh || row.notes));
    setFormError(null);
    setIsFormOpen(true);
  };

  const handleCancel = () => {
    setIsFormOpen(false);
    setEditingIndex(null);
    setFormError(null);
  };

  const handleApplyPreset = (preset) => {
    setForm((prev) => ({
      ...prev,
      relationshipType: preset.relationshipType,
      selfKh: preset.selfKh,
      otherKh: preset.otherKh,
      reverseSelfKh: preset.reverseSelfKh || '',
      reverseOtherKh: preset.reverseOtherKh || '',
    }));
    setFormError(null);
  };

  const persistList = async (nextList) => {
    if (typeof onSaveRelationships !== 'function') return;
    try {
      setIsSaving(true);
      await onSaveRelationships(nextList);
    } catch (err) {
      console.warn('[RelationshipPronounMatrix] Save failed:', err);
      setFormError(err?.message || 'រក្សាទុកមិនបានជោគជ័យ');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const fromVal = String(form.from || '').trim();
    const toVal = String(form.to || '').trim();
    const selfVal = String(form.selfKh || '').trim();
    const otherVal = String(form.otherKh || '').trim();

    if (!fromVal || !toVal) {
      setFormError('សូមបញ្ចូលឈ្មោះ អ្នកនិយាយ (From) និង អ្នកស្ដាប់ (To)');
      return;
    }
    if (!selfVal || !otherVal) {
      setFormError('សូមបញ្ចូលសព្វនាម ហៅខ្លួនឯង និង ហៅអ្នកស្ដាប់');
      return;
    }

    const normalized = normalizeRelationshipEntry({
      ...form,
      id: editingIndex !== null ? (safeList[editingIndex]?.id || form.id) : undefined,
      from: fromVal,
      to: toVal,
      selfKh: selfVal,
      otherKh: otherVal,
    });
    if (!normalized) return;

    const nextList = [...safeList];
    if (editingIndex !== null && editingIndex >= 0 && editingIndex < nextList.length) {
      nextList[editingIndex] = normalized;
    } else {
      nextList.push(normalized);
    }

    await persistList(nextList);
    setIsFormOpen(false);
    setEditingIndex(null);
    setFormError(null);
  };

  const handleDelete = async (idx) => {
    const nextList = safeList.filter((_, i) => i !== idx);
    await persistList(nextList);
    if (editingIndex === idx) {
      setIsFormOpen(false);
      setEditingIndex(null);
    }
  };

  const datalistId = 'series-glossary-character-suggestions';

  return (
    <div
      data-testid="relationship-pronoun-matrix"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        marginTop: 8,
        paddingTop: 8,
        borderTop: '1px solid var(--border-subtle)',
      }}
    >
      {/* Section Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
          <Users size={12} color="#A78BFA" />
          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#DDD6FE', letterSpacing: '0.01em' }}>
            ទំនាក់ទំនង & សព្វនាម ({safeList.length})
          </span>
        </div>
        {!isFormOpen && onSaveRelationships && (
          <button
            type="button"
            data-testid="btn-add-relationship"
            onClick={openAddForm}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              fontSize: '0.68rem',
              fontWeight: 700,
              background: 'rgba(139, 92, 246, 0.16)',
              border: '1px solid rgba(167, 139, 250, 0.4)',
              color: '#DDD6FE',
              cursor: 'pointer',
            }}
            title="បន្ថែមទំនាក់ទំនងតួអង្គ និងសព្វនាម (From → To)"
          >
            <Plus size={11} />
            <span>បន្ថែម</span>
          </button>
        )}
      </div>

      {/* Existing Relationship Rows */}
      {safeList.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {safeList.map((row, idx) => (
            <div
              key={row.id || `${row.from}_${row.to}_${idx}`}
              data-testid={`relationship-row-${idx}`}
              style={{
                background: 'var(--bg-elevated-panel)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-xs)',
                padding: '6px 8px',
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: '0.72rem', color: 'var(--text-primary)' }}>
                  <strong style={{ fontWeight: 700 }}>{row.from}</strong>
                  <ArrowRight size={11} color="var(--text-dim)" />
                  <strong style={{ fontWeight: 700 }}>{row.to}</strong>
                  <span
                    style={{
                      fontSize: '0.62rem',
                      fontWeight: 700,
                      padding: '1px 5px',
                      borderRadius: 3,
                      background: 'rgba(139, 92, 246, 0.14)',
                      border: '1px solid rgba(167, 139, 250, 0.3)',
                      color: '#C4B5FD',
                    }}
                  >
                    {getRelationshipTypeLabel(row.relationshipType)}
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: '0.68rem', color: 'var(--text-secondary)' }}>
                  <span style={{ color: '#67E8F9', fontWeight: 600 }}>
                    {row.selfKh} / {row.otherKh}
                  </span>
                  {(row.reverseSelfKh || row.reverseOtherKh) && (
                    <span style={{ color: 'var(--text-dim)' }}>
                      ⇄ {row.reverseSelfKh || '?'} / {row.reverseOtherKh || '?'}
                    </span>
                  )}
                  {row.notes && (
                    <span style={{ color: 'var(--text-dim)', fontStyle: 'italic' }}>
                      · {row.notes}
                    </span>
                  )}
                </div>
              </div>

              {onSaveRelationships && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                  <button
                    type="button"
                    data-testid={`btn-edit-relationship-${idx}`}
                    disabled={isSaving}
                    onClick={() => openEditForm(row, idx)}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: 3,
                      cursor: 'pointer',
                      color: 'var(--text-muted)',
                      borderRadius: 4,
                      display: 'inline-flex',
                    }}
                    title="កែប្រែទំនាក់ទំនងនេះ"
                  >
                    <Edit2 size={11} />
                  </button>
                  <button
                    type="button"
                    data-testid={`btn-delete-relationship-${idx}`}
                    disabled={isSaving}
                    onClick={() => handleDelete(idx)}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: 3,
                      cursor: 'pointer',
                      color: 'rgba(248, 113, 113, 0.8)',
                      borderRadius: 4,
                      display: 'inline-flex',
                    }}
                    title="លុបទំនាក់ទំនងនេះ"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      ) : (
        !isFormOpen && (
          <div style={{ fontSize: '0.69rem', color: 'var(--text-dim)', lineHeight: 1.45 }}>
            កំណត់គូតួអង្គ (ឧ. តួស្រី → តួប្រុស : អូន/បង ឬ កូន → ម៉ាក់/ប៉ា) ដើម្បីឱ្យ AI ប្រើសព្វនាមខ្មែរត្រូវតាមឈុត។
          </div>
        )
      )}

      {/* Add / Edit Relationship Form */}
      {isFormOpen && (
        <form
          onSubmit={handleSubmit}
          data-testid="relationship-editor-form"
          style={{
            background: 'var(--bg-workspace-base)',
            border: '1px solid rgba(167, 139, 250, 0.35)',
            borderRadius: 'var(--radius-xs)',
            padding: '8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 7,
          }}
        >
          {characterSuggestions.length > 0 && (
            <datalist id={datalistId}>
              {characterSuggestions.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          )}

          {/* Quick Presets */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.65rem', color: 'var(--text-dim)', fontWeight: 600 }}>
              <Sparkles size={10} color="#A78BFA" />
              <span>គំរូរហ័ស (Quick Presets):</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {RELATIONSHIP_QUICK_PRESETS.map((preset) => {
                const isSelected =
                  form.relationshipType === preset.relationshipType &&
                  form.selfKh === preset.selfKh &&
                  form.otherKh === preset.otherKh;
                return (
                  <button
                    key={preset.key}
                    type="button"
                    data-testid={`preset-rel-${preset.key}`}
                    onClick={() => handleApplyPreset(preset)}
                    style={{
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontSize: '0.64rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: isSelected
                        ? '1px solid rgba(167, 139, 250, 0.7)'
                        : '1px solid var(--border-subtle)',
                      background: isSelected
                        ? 'rgba(139, 92, 246, 0.22)'
                        : 'var(--bg-elevated-panel)',
                      color: isSelected ? '#EDE9FE' : 'var(--text-secondary)',
                    }}
                    title={`${preset.label} (${preset.selfKh} / ${preset.otherKh})`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* From -> To */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 5, alignItems: 'center' }}>
            <input
              type="text"
              list={characterSuggestions.length > 0 ? datalistId : undefined}
              value={form.from}
              onChange={(e) => setForm((p) => ({ ...p, from: e.target.value }))}
              placeholder="អ្នកនិយាយ (ឧ. តួស្រី)"
              className="capcut-input"
              style={{ fontSize: '0.72rem', padding: '4px 7px' }}
              autoFocus
            />
            <ArrowRight size={12} color="var(--text-dim)" />
            <input
              type="text"
              list={characterSuggestions.length > 0 ? datalistId : undefined}
              value={form.to}
              onChange={(e) => setForm((p) => ({ ...p, to: e.target.value }))}
              placeholder="អ្នកស្ដាប់ (ឧ. តួប្រុស)"
              className="capcut-input"
              style={{ fontSize: '0.72rem', padding: '4px 7px' }}
            />
          </div>

          {/* Relationship Type */}
          <select
            value={form.relationshipType}
            onChange={(e) => setForm((p) => ({ ...p, relationshipType: e.target.value }))}
            className="capcut-input"
            style={{
              fontSize: '0.72rem',
              padding: '4px 7px',
              background: 'var(--bg-elevated-panel)',
              color: 'var(--text-primary)',
            }}
          >
            {RELATIONSHIP_TYPES.map((t) => (
              <option key={t.value} value={t.value} style={{ background: '#14171D', color: '#F8FAFC' }}>
                {t.labelKh} ({t.value})
              </option>
            ))}
          </select>

          {/* Self / Other Pronouns */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
            <input
              type="text"
              value={form.selfKh}
              onChange={(e) => setForm((p) => ({ ...p, selfKh: e.target.value }))}
              placeholder="ហៅខ្លួនឯង (ឧ. អូន)"
              className="capcut-input"
              style={{ fontSize: '0.72rem', padding: '4px 7px' }}
            />
            <input
              type="text"
              value={form.otherKh}
              onChange={(e) => setForm((p) => ({ ...p, otherKh: e.target.value }))}
              placeholder="ហៅអ្នកស្ដាប់ (ឧ. បង)"
              className="capcut-input"
              style={{ fontSize: '0.72rem', padding: '4px 7px' }}
            />
          </div>

          {/* Optional Reverse & Notes toggle */}
          <button
            type="button"
            onClick={() => setShowReverse((prev) => !prev)}
            style={{
              alignSelf: 'flex-start',
              background: 'none',
              border: 'none',
              padding: 0,
              fontSize: '0.66rem',
              color: 'var(--text-dim)',
              cursor: 'pointer',
              textDecoration: 'underline',
            }}
          >
            {showReverse ? 'លាក់សព្វនាមត្រឡប់ & កំណត់ចំណាំ' : '+ សព្វនាមត្រឡប់ (To → From) / កំណត់ចំណាំ'}
          </button>

          {showReverse && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
                <input
                  type="text"
                  value={form.reverseSelfKh}
                  onChange={(e) => setForm((p) => ({ ...p, reverseSelfKh: e.target.value }))}
                  placeholder="ត្រឡប់: ហៅខ្លួន (ឧ. បង)"
                  className="capcut-input"
                  style={{ fontSize: '0.70rem', padding: '4px 7px' }}
                />
                <input
                  type="text"
                  value={form.reverseOtherKh}
                  onChange={(e) => setForm((p) => ({ ...p, reverseOtherKh: e.target.value }))}
                  placeholder="ត្រឡប់: ហៅអ្នកស្ដាប់ (ឧ. អូន)"
                  className="capcut-input"
                  style={{ fontSize: '0.70rem', padding: '4px 7px' }}
                />
              </div>
              <input
                type="text"
                value={form.notes}
                onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
                placeholder="កំណត់ចំណាំ (Optional, ឧ. ពេលខឹងប្រើ ខ្ញុំ/លោក)"
                className="capcut-input"
                style={{ fontSize: '0.70rem', padding: '4px 7px' }}
              />
            </div>
          )}

          {formError && (
            <div style={{ fontSize: '0.68rem', color: '#FCA5A5' }}>{formError}</div>
          )}

          {/* Actions */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5 }}>
            <button
              type="button"
              onClick={handleCancel}
              disabled={isSaving}
              className="btn-secondary"
              style={{ minHeight: 24, padding: '2px 8px', fontSize: '0.70rem' }}
            >
              <X size={11} />
              <span>បោះបង់</span>
            </button>
            <button
              type="submit"
              data-testid="btn-save-relationship"
              disabled={isSaving}
              className="btn-primary"
              style={{ minHeight: 24, padding: '2px 9px', fontSize: '0.70rem' }}
            >
              <Check size={11} />
              <span>{isSaving ? 'កំពុងរក្សា...' : (editingIndex !== null ? 'ធ្វើបច្ចុប្បន្នភាព' : 'រក្សាទុក')}</span>
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
