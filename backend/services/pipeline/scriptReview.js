// Advisory only. A cue with both flags counts once in the total.
function summarizeScriptReview(segments) {
  let count = 0;
  let timing = 0;
  let speaker = 0;
  for (const cue of segments) {
    if (cue?.uncertainTiming) timing++;
    if (cue?.speakerReviewNeeded) speaker++;
    if (cue?.uncertainTiming || cue?.speakerReviewNeeded) count++;
  }
  return { count, timing, speaker };
}

function scriptCompletionDetails(status, segments) {
  if (status !== 'completed') return {};
  const reviewSummary = summarizeScriptReview(segments);
  if (!reviewSummary.count) return {};
  const { count, timing, speaker } = reviewSummary;
  return {
    completedWithReview: true,
    reviewSummary,
    message: `Completed with Review · ${count} ឃ្លា (Timing ${timing}, Voice ${speaker})`,
  };
}

module.exports = { summarizeScriptReview, scriptCompletionDetails };
