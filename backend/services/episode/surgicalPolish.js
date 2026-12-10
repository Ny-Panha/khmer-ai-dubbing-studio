const { getSegmentKhmerText } = require("../../models/segmentModel");

const normalizePolishText = (text) => String(text ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

function applySurgicalPolishToSegment(original, reviewed) {
  const currentText = getSegmentKhmerText(original);
  const reviewedText = getSegmentKhmerText(reviewed);
  const changed = normalizePolishText(currentText) !== normalizePolishText(reviewedText);
  const reviewMetadata = {
    translationStyle: "compact",
    compactReviewVersion: reviewed.compactReviewVersion,
    compactReviewedSource: reviewed.compactReviewedSource,
    compactReviewedText: reviewed.compactReviewedText,
    compactReviewDecision: changed ? "fixed" : "kept",
  };

  if (!changed) return { ...original, ...reviewMetadata };

  return {
    ...original,
    originalKhmerText: original.originalKhmerText || currentText,
    textKh: reviewedText,
    khmerTranslatedText: reviewedText,
    khmerText: reviewedText,
    khmer: reviewedText,
    textStatus: "retranslated",
    audioOutdated: true,
    audioGenerated: false,
    ttsStatus: "outdated",
    ...reviewMetadata,
  };
}

module.exports = {
  applySurgicalPolishToSegment,
};
