// Give the existing bounded repair loop specific feedback. Do not substitute
// pronouns or insert a canned translation into the user's script.
const PURE_META_SOUND_LABEL_RE = /^\s*(?:សំឡេងឧទាន|សំឡេងសើច|សំឡេងក្អក|សំឡេងយំ|សំឡេងដកដង្ហើម|សំឡេងហឺត|សំឡេងស្រែក)[\s!?.។៕]*$/u;
const NON_INTERJECTION_DIALOGUE_CHAR_RE = /[^\s，。！？、,.!?~～…\-—()\[\]{}【】哼啊嗯哦喔噢哈呵嘿嘻咳呜唉哇哎呀呦呃咦诶嘘啧嘶]/u;

function spokenKhmerIssue(source, text) {
  if (!source || !text) return null;
  let reason;
  if (PURE_META_SOUND_LABEL_RE.test(text) && NON_INTERJECTION_DIALOGUE_CHAR_RE.test(source)) {
    reason = 'ឃ្លាដើមជាពាក្យសន្ទនាពិត កុំជំនួសដោយស្លាក «សំឡេងឧទាន» ឬ «សំឡេងសើច»។ បកប្រែអត្ថន័យនិយាយពិតជាភាសាខ្មែរខ្លីៗ (ឧ. 哼还能有谁 ➜ មានអ្នកណាទៀត!)។';
  } else if (/[ាិីឹឺុូួើឿៀេែៃោៅ]{2}/u.test(text)) {
    reason = 'ពិនិត្យស្រៈជាន់គ្នា និងអក្ខរាវិរុទ្ធខ្មែរ។';
  } else if (/非说|硬说|一口咬定/u.test(source) && /ប្រតាក/u.test(text)) {
    reason = 'ប្រើ «ចេះតែចោទថា» ពេលចោទគេ ឬ «ទទូចថា» តាមបរិបទ។ កុំប្រើ «ប្រតាក»។';
  } else if (/火锅|火鍋/u.test(source) && /ហ្វឺ|គុយទាវ/u.test(text) && !/粉|面|麵/u.test(source) &&
      !/ស៊ុប|ហតផត|ហុតផត|ឆ្នាំងក្តៅ|ឆ្នាំងក្ដៅ/u.test(text)) {
    reason = '火锅 ជាស៊ុបឆ្នាំងក្ដៅ។ រក្សាឈ្មោះម្ហូប កុំប្ដូរទៅហ្វឺ។';
  } else if (/[谁誰].*偷.*[谁誰].*荷包(?!蛋)/u.test(source) &&
      (!/ថង់លុយ|ថង់ប្រាក់|កាបូប|ថង់កាក់/u.test(text) || /ពួកនាក់|(?:^|\s)ត\s/u.test(text))) {
    reason = 'រក្សាសំណួរថាអ្នកណាលួចថង់លុយអ្នកណា។ កុំលុបកម្មបទ ឬបន្ថែមអក្សរដាច់។';
  } else if (/偷.{0,5}荷包(?!蛋)/u.test(source) && !/លួច|ឆក់|យក|បាត់/u.test(text)) {
    reason = 'រក្សាន័យលួចថង់លុយ និងអ្នកដែលត្រូវគេចោទ។ កុំយកសកម្មភាពពីឃ្លាបន្ទាប់មកជំនួស។';
  } else if (/抢.{0,5}荷包(?!蛋)/u.test(source) && /ដំអប|ដបថង់/u.test(text)) {
    reason = 'ប្រើ «ឆក់ថង់លុយ» ឬ «ដណ្ដើមថង់លុយ» តាមបរិបទ។';
  } else if (/扒.{0,4}裤/u.test(source) && (/បាតខោ|បាតសម្លៀក/u.test(text) ||
      (/专门|專門/u.test(source) && !/想|打算|准备|準備/u.test(source) && /បម្រុង|ខោអាវ/u.test(text)))) {
    reason = '扒裤子 មានន័យថាទាញខោចុះ ឬស្រាតខោ។ 专门 ពិពណ៌នាទង្វើ កុំបន្ថែមថាគ្រាន់តែបម្រុងធ្វើ។ រក្សាថាអ្នកណាធ្វើទៅលើអ្នកណា។';
  } else if (/你这[个種种]变态/u.test(source) && /ឃោរឃៅ/u.test(text)) {
    reason = '变态 ជាពាក្យជេរមនុស្សខិលខូច ឬមនុស្សមិនប្រក្រតី។ ប្រើពាក្យតាមបរិបទ កុំប្ដូរទៅជាឃោរឃៅ។';
  } else if (/憋着坏|憋坏/u.test(source) && /កំហក/u.test(text)) {
    reason = '憋着坏 មានន័យថាលួចគិតអាក្រក់ ឬមានគំនិតខូច។ កុំប្រើពាក្យ «កំហក»។';
  } else if (/(?:主动|自己|自動)送上门/u.test(source) && !/[死杀殺命]/u.test(source) && /កន្លែងស្លាប់|រកស្លាប់/u.test(text)) {
    reason = '主动送上门 មានន័យថាមករកដល់កន្លែងដោយខ្លួនឯង។ កុំបន្ថែមពាក្យ «ស្លាប់» ដែលគ្មានក្នុងឃ្លាដើម។';
  }
  return reason ? { valid: false, code: 'SPOKEN_KHMER', reason } : null;
}

module.exports = { spokenKhmerIssue };
