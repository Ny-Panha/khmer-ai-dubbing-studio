// Hydrated flags reflect manual corrections more recently than a saved job summary.
export function scriptReview(result, summary = null) {
  if (Array.isArray(result?.segments)) {
    let count = 0;
    let timing = 0;
    let speaker = 0;
    for (const cue of result.segments) {
      if (cue?.uncertainTiming) timing++;
      if (cue?.speakerReviewNeeded) speaker++;
      if (cue?.uncertainTiming || cue?.speakerReviewNeeded) count++;
    }
    return count ? { count, timing, speaker } : null;
  }
  const review = summary ?? result?.reviewSummary;
  return review?.count > 0 ? review : null;
}

export function reviewMessage(review) {
  return `Completed with Review · ${review.count} ឃ្លា (Timing ${review.timing}, Voice ${review.speaker})`;
}

export function completedReviewFields(result) {
  const reviewSummary = scriptReview(result);
  return reviewSummary ? { completedWithReview: true, reviewSummary } : {};
}

export function batchReviewMessage(message, ids, episodes) {
  if (!ids.length) return message;
  const labels = episodes.filter(ep => ids.includes(ep.id)).map(ep => 'EP' + (ep.episodeNumber || ep.id));
  return `${message} • Completed with Review (${ids.length}) — ${labels.join(', ')}`;
}
