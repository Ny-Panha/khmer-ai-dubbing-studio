'use strict';

/**
 * Step 1 translation rule: the name written in the source cue always wins over the cast sheet.
 * Shared by the standalone SRT translator prompts and the batch Step 1 retranslate prompts.
 */
const SOURCE_NAME_WINS_RULE = `SOURCE NAME WINS OVER CAST SHEET (HARD RULE):
- The name written in the source cue is the truth. Romanize THAT exact name (Chinese names => Capitalized Spaced Hanyu Pinyin without tone marks; English names keep their original spelling).
- The cast sheet only locks the spelling for the SAME character. It must NEVER substitute a different character's name: if the source cue says 小川, output Xiao Chuan even when the cast sheet contains 林川 = Lin Chuan.
- If a source name is not in the cast sheet, romanize it consistently and keep that exact spelling for the rest of the file.
- Regression example: 你和小川那么好 => «អ្នកជាមួយ Xiao Chuan ល្អនឹងគ្នាណាស់» (NOT «អូនជាមួយ Lin Chuan ល្អនឹងគ្នាខ្លាំងណាស់» — no invented អូន, no name substitution). Write the Khmer line without the « » marks.`;

module.exports = { SOURCE_NAME_WINS_RULE };
