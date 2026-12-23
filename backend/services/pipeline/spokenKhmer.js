// Give the existing bounded repair loop specific feedback. Do not substitute
// pronouns or insert a canned translation into the user's script.
function spokenKhmerIssue(source, text) {
  if (!source || !text) return null;
  let reason;
  if (/[ាិីឹឺុូួើឿៀេែៃោៅ]{2}/u.test(text)) {
    reason = 'ពិនិត្យស្រៈជាន់គ្នា និងអក្ខរាវិរុទ្ធខ្មែរ។';
  } else if (/偷.{0,5}荷包(?!蛋)/u.test(source) && !/លួច|ឆក់|យក|បាត់/u.test(text)) {
    reason = 'រក្សាន័យលួចថង់លុយ និងអ្នកដែលត្រូវគេចោទ។ កុំយកសកម្មភាពពីឃ្លាបន្ទាប់មកជំនួស។';
  } else if (/抢.{0,5}荷包(?!蛋)/u.test(source) && /ដំអប|ដបថង់/u.test(text)) {
    reason = 'ប្រើ «ឆក់ថង់លុយ» ឬ «ដណ្ដើមថង់លុយ» តាមបរិបទ។';
  } else if (/扒.{0,4}裤/u.test(source) && /បាតខោ|បាតសម្លៀក/u.test(text)) {
    reason = '扒裤子 មានន័យថាទាញខោចុះ ឬស្រាតខោ។ រក្សាថាអ្នកណាធ្វើទៅលើអ្នកណា។';
  } else if (/你这[个種种]变态/u.test(source) && /ឃោរឃៅ/u.test(text)) {
    reason = '变态 ជាពាក្យជេរមនុស្សខិលខូច ឬមនុស្សមិនប្រក្រតី។ ប្រើពាក្យតាមបរិបទ កុំប្ដូរទៅជាឃោរឃៅ។';
  }
  return reason ? { valid: false, code: 'SPOKEN_KHMER', reason } : null;
}

module.exports = { spokenKhmerIssue };
