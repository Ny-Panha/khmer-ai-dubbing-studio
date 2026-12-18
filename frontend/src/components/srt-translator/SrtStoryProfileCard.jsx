import React, { useState } from 'react';
import { BookOpen, Users, Tag, Wrench, ChevronDown, ChevronUp } from 'lucide-react';

const GENRE_LABELS = {
  historical_comedy: 'បុរាណកំប្លែង / ឆ្លងភព',
  historical_palace: 'បុរាណ / រាជវាំង / គុន',
  action_mecha: 'ប្រយុទ្ធ / គ្រឿងយន្ត / ប្រព័ន្ធ',
  urban_ceo: 'សម័យទំនើប / លោកប្រធាន / សងសឹក',
  school_comedy: 'សាលារៀន / កំប្លែង',
  romance: 'ស្នេហា / ប្ដីប្រពន្ធ',
  horror_thriller: 'ភ័យរន្ធត់ / ស៊ើបអង្កេត',
  modern_drama: 'សម័យទំនើប / ដ្រាម៉ា',
};

export default function SrtStoryProfileCard({ profile, sourceLanguage = 'zh' }) {
  const [expanded, setExpanded] = useState(true);
  if (!profile) return null;

  const isEnglish = sourceLanguage === 'en';
  const cast = Array.isArray(profile.castVoiceSheet) ? profile.castVoiceSheet : [];
  const glossary = Array.isArray(profile.lockedGlossary) ? profile.lockedGlossary : [];
  const homophones = Array.isArray(profile.asrHomophones) && profile.asrHomophones.length > 0
    ? profile.asrHomophones
    : (Array.isArray(profile.nameVariants) ? profile.nameVariants : []);
  const genreLabel = GENRE_LABELS[profile.primaryGenre] || profile.primaryGenre || 'Drama';

  return (
    <div className="srt-story-card" data-testid="srt-story-profile-card">
      <div className="srt-story-card-header">
        <div className="srt-story-title-group">
          <BookOpen size={15} className="srt-accent-cyan" />
          <span className="srt-story-title">{profile.storyTitleKm || profile.storySlugEn}</span>
          <span className="srt-genre-pill">{genreLabel}</span>
        </div>
        <button
          type="button"
          className="srt-collapse-btn"
          onClick={() => setExpanded((v) => !v)}
          aria-label="Toggle Story Profile"
        >
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>

      {profile.summaryKm && (
        <p className="srt-story-summary">{profile.summaryKm}</p>
      )}

      {expanded && (
        <div className="srt-story-details">
          {profile.actingStyleNotes && (
            <div className="srt-acting-note">
              <strong>ស្ទីលបកប្រែ៖</strong> {profile.actingStyleNotes}
            </div>
          )}

          {cast.length > 0 && (
            <div className="srt-chip-section">
              <div className="srt-chip-heading">
                <Users size={12} /> តួអង្គ &amp; ភេទ ({cast.length})
              </div>
              <div className="srt-chip-list">
                {cast.slice(0, 12).map((c, idx) => {
                  const srcName = c.sourceName || c.zhName || '';
                  const dispName = c.displayName || c.pinyinName || srcName;
                  const showArrow = !isEnglish && srcName && dispName && srcName !== dispName;
                  return (
                    <span
                      key={`${srcName || dispName}-${idx}`}
                      className={`srt-cast-chip is-${c.gender === 'female' ? 'female' : 'male'}`}
                      title={`${c.role || ''} — ${c.pronounRule || c.tone || ''}`}
                    >
                      {showArrow ? (
                        <>
                          {srcName} ➜ <strong>{dispName}</strong> ({c.gender === 'female' ? 'ស្រី' : 'ប្រុស'})
                        </>
                      ) : (
                        <>
                          <strong>{dispName || srcName}</strong> ({c.gender === 'female' ? 'ស្រី' : 'ប្រុស'})
                        </>
                      )}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {glossary.length > 0 && (
            <div className="srt-chip-section">
              <div className="srt-chip-heading">
                <Tag size={12} /> {isEnglish ? 'Locked Glossary (EN ➜ KM)' : 'Locked Glossary'} ({glossary.length})
              </div>
              <div className="srt-chip-list">
                {glossary.slice(0, 14).map((g, idx) => {
                  const srcTerm = g.source || g.zh || '';
                  return (
                    <span key={`${srcTerm}-${idx}`} className="srt-glossary-chip">
                      {srcTerm} ➜ {g.km}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {homophones.length > 0 && (
            <div className="srt-chip-section">
              <div className="srt-chip-heading">
                <Wrench size={12} /> {isEnglish ? 'ឈ្មោះ / អក្ខរាវិរុទ្ធផ្សេងៗ' : 'កែ ASR Homophones'} ({homophones.length})
              </div>
              <div className="srt-chip-list">
                {homophones.slice(0, 10).map((h, idx) => {
                  const wrong = h.wrongSource || h.wrongZh || '';
                  const target = h.km || h.correctSource || h.correctZh || '';
                  return (
                    <span key={`${wrong}-${idx}`} className="srt-homophone-chip">
                      {wrong} ➜ {target}
                    </span>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
