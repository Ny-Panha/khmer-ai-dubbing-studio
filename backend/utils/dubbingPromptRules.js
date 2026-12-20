'use strict';

/**
 * Canonical Chinese-to-Khmer Drama Dubbing Prompt, 10 Hard Rules,
 * Exhaustive Live Spoken Cambodian Dubbing Lexicon, Bookish-Khmer Detector/Repair Rules,
 * Duration Budget, Source-Name-Wins Guard, Speaker-Cluster Gender Consistency,
 * and Targeted Self-Check / Repair Helpers.
 *
 * Single source of truth for EVERY Khmer generation, retranslation, surgical polish,
 * SRT translation, and repair entrypoint.
 */

const { toSpacedAsciiPinyin, hasChineseCharacters } = require('./pinyinSpeakerUtils');
const { detectSpeakerGender } = require('../models/speakerRegistry');

const SPOKEN_KHMER_PROMPT_VERSION = 'v17_spoken_khmer_dubbing_lexicon';

// ---------------------------------------------------------------------------
// Locked backward-compatible maps (DO NOT mutate keys or values)
// ---------------------------------------------------------------------------

const DUBBING_IDIOM_MAP = Object.freeze({
  '戴绿帽子': 'ត្រូវគេក្បត់',
  '普信': 'ជឿជាក់ខ្លួនឯងពេក',
  '厚颜无耻': 'មុខក្រាស់',
  '脑子有毛病': 'ឆ្កួត',
  '吃醋': 'ប្រច័ណ្ឌ',
  '绿茶': 'ស្រីក្លែងធ្វើស្លូត',
  '渣男': 'ប្រុសថោកទាប',
  '打脸': 'ធ្វើឲ្យខ្មាសមុខ',
  '逆袭': 'ងើបឡើងវិញឈ្នះគេ',
});

const DUBBING_TITLE_MAP = Object.freeze({
  '小姐': 'អ្នកនាង',
  '少爷': 'លោកប្រុស',
  '姑爷': 'កូនប្រសា',
  '阿姨': 'មីង',
});

// ---------------------------------------------------------------------------
// Extended Localized ZH/EN -> Khmer Titles (120+ entries, 0 Thai/Lao/Hanzi leaks)
// ---------------------------------------------------------------------------

const EXTENDED_DUBBING_TITLE_MAP = Object.freeze({
  // Core 4 (mirrored for convenience)
  ...DUBBING_TITLE_MAP,
  // Family & Kinship
  '妈': 'ម៉ាក់',
  '妈妈': 'ម៉ាក់',
  '爸': 'ប៉ា',
  '爸爸': 'ប៉ា',
  '奶奶': 'យាយ',
  '爷爷': 'តា',
  '外婆': 'យាយ',
  '外公': 'តា',
  '老太太': 'យាយចាស់',
  '老爷子': 'តាចាស់',
  '哥': 'បងប្រុស',
  '哥哥': 'បងប្រុស',
  '姐': 'បងស្រី',
  '姐姐': 'បងស្រី',
  '弟': 'ប្អូនប្រុស',
  '弟弟': 'ប្អូនប្រុស',
  '妹': 'ប្អូនស្រី',
  '妹妹': 'ប្អូនស្រី',
  '叔叔': 'ពូ',
  '伯伯': 'អ៊ំ',
  '舅舅': 'ពូ',
  '姑姑': 'មីង',
  '二姑': 'មីងទីពីរ',
  '岳母': 'ម៉ាក់ក្មេក',
  '婆婆': 'ម៉ាក់ក្មេក',
  '岳父': 'ប៉ាក្មេក',
  '儿媳': 'កូនប្រសាស្រី',
  '闺女': 'កូនស្រី',
  '女儿': 'កូនស្រី',
  '儿子': 'កូនប្រុស',
  '孙子': 'ចៅប្រុស',
  '孙女': 'ចៅស្រី',
  '嫂子': 'បងថ្លៃស្រី',
  '姐夫': 'បងថ្លៃប្រុស',
  // Romance / Marriage / Money / Divorce
  '老公': 'ប្តី',
  '老婆': 'ប្រពន្ធ',
  '未婚夫': 'គូដណ្តឹង',
  '未婚妻': 'គូដណ្តឹង',
  '男朋友': 'សង្សារ',
  '女友': 'សង្សារ',
  '前任': 'សង្សារចាស់',
  '前夫': 'ប្តីចាស់',
  '前妻': 'ប្រពន្ធចាស់',
  '小三': 'ស្រីក្រៅ',
  '情敌': 'គូប្រជែងស្នេហា',
  '白月光': 'ស្នេហាដំបូងក្នុងចិត្ត',
  '离婚协议': 'លិខិតលែងលះ',
  '彩礼': 'ថ្លៃបណ្ណាការ',
  '嫁妆': 'ទ្រព្យខាងស្រី',
  '分手费': 'លុយបែកគ្នា',
  '备胎': 'មនុស្សរង់ចាំ',
  // School / University
  '学长': 'សិស្សច្បង',
  '学姐': 'សិស្សច្បងស្រី',
  '学弟': 'សិស្សប្អូន',
  '学妹': 'សិស្សប្អូន',
  '同学': 'មិត្តរួមថ្នាក់',
  '同桌': 'មិត្តរួមតុ',
  '班长': 'ប្រធានថ្នាក់',
  '校花': 'ស្រីស្អាតសាលា',
  '校草': 'ប្រុសស្អាតសាលា',
  '班主任': 'គ្រូបន្ទុកថ្នាក់',
  '校长': 'នាយកសាលា',
  '老师': 'គ្រូ',
  '教授': 'សាស្ត្រាចារ្យ',
  // Corporate / Office / Wealth
  '总裁': 'លោកប្រធាន',
  '董事长': 'លោកប្រធានធំ',
  '总经理': 'អ្នកគ្រប់គ្រងទូទៅ',
  '经理': 'អ្នកគ្រប់គ្រង',
  '总监': 'ប្រធានផ្នែក',
  '秘书': 'លេខា',
  '助理': 'ជំនួយការ',
  '主管': 'ប្រធានក្រុម',
  '老板': 'ចៅហ្វាយ',
  '老大': 'បងធំ/ចៅហ្វាយ',
  '夫人': 'លោកស្រី',
  '太太': 'លោកស្រី',
  '管家': 'មេផ្ទះ',
  '保镖': 'អង្គរក្ស',
  '司机': 'អ្នកបើកឡាន',
  '实习生': 'បុគ្គលិកហាត់ការ',
  '客户': 'ភ្ញៀវ',
  // Medical / Police / Legal
  '医生': 'គ្រូពេទ្យ',
  '护士': 'អ្នកថែទាំ/ពេទ្យ',
  '院长': 'ប្រធានពេទ្យ',
  '急诊室': 'បន្ទប់សង្គ្រោះបន្ទាន់',
  '警察': 'ប៉ូលិស',
  '队长': 'មេប៉ូលិស',
  '警官': 'អធិការ',
  '卧底': 'ប៉ូលិសសម្ងាត់',
  '律师': 'មេធាវី',
  '法官': 'ចៅក្រម',
  '嫌疑人': 'ជនសង្ស័យ',
  // Palace / Historical / Wuxia / Xianxia
  '皇上': 'ព្រះអង្គ',
  '陛下': 'ព្រះអង្គ',
  '皇后': 'ម្ចាស់ក្សត្រី',
  '太后': 'ព្រះមាតា',
  '太子': 'ព្រះរាជបុត្រ',
  '殿下': 'ព្រះអង្គ',
  '王爷': 'ព្រះអង្គ',
  '王妃': 'អ្នកម្នាង',
  '侧妃': 'អ្នកម្នាង',
  '公主': 'ព្រះនាង',
  '郡主': 'អ្នកនាងម្ចាស់',
  '大人': 'លោកធំ',
  '将军': 'មេទ័ព',
  '丞相': 'សេនាបតី',
  '公公': 'មហាតលិក',
  '丫鬟': 'អ្នកបម្រើ',
  '奴婢': 'ខ្ញុំម្ចាស់',
  '奴才': 'ទូលបង្គំ',
  '嬷嬷': 'ម៉ែដោះ',
  '师父': 'លោកគ្រូ',
  '师兄': 'សិស្សច្បង',
  '师姐': 'សិស្សច្បងស្រី',
  '师弟': 'សិស្សប្អូន',
  '师妹': 'សិស្សប្អូនស្រី',
  '长老': 'ព្រឹទ្ធាចារ្យ',
  '宗主': 'ម្ចាស់បក្ស',
  '掌门': 'ម្ចាស់បក្ស',
  '魔尊': 'ស្ដេចបិសាច',
  '仙子': 'ទេពអប្សរ',
  // System / Game / Rebirth / Tropes
  '宿主': 'អ្នក',
  '系统': 'ប្រព័ន្ធ',
  '任务': 'បេសកកម្ម',
  '奖励': 'រង្វាន់',
  '惩罚': 'ទណ្ឌកម្ម',
  '积分': 'ពិន្ទុ',
  '等级': 'កម្រិត',
  '穿越': 'ឆ្លងភព',
  '重生': 'កើតជាថ្មី',
  '女主': 'តួស្រី',
  '男主': 'តួប្រុស',
  '反派': 'តួអាក្រក់',
  '炮灰': 'តួស្លាប់ចោល',
  // Everyday Drama Objects
  '荷包': 'ថង់លុយ',
  '红包': 'អាំងប៉ាវ',
  '聘礼': 'បណ្ណាការ',
  '支票': 'សែក',
  '黑卡': 'កាតខ្មៅ',
  '合同': 'កិច្ចសន្យា',
  '监控': 'CCTV',
  '外卖': 'ម្ហូបដឹកដល់ផ្ទះ',
  // Common English Titles -> Khmer
  'Miss': 'អ្នកនាង',
  'Mrs': 'លោកស្រី',
  'Madam': 'លោកស្រី',
  'Young Master': 'លោកប្រុស',
  'Master': 'លោកម្ចាស់',
  'Auntie': 'មីង',
  'Uncle': 'ពូ',
  'Teacher': 'គ្រូ',
  'Doctor': 'គ្រូពេទ្យ',
  'Nurse': 'អ្នកថែទាំ/ពេទ្យ',
  'Boss': 'ចៅហ្វាយ',
});

// ---------------------------------------------------------------------------
// Extended Idioms, Drama Tropes & Slang by Meaning (95+ entries, 0 leaks)
// ---------------------------------------------------------------------------

const EXTENDED_DUBBING_IDIOM_MAP = Object.freeze({
  // Core 9 (locked values preserved)
  ...DUBBING_IDIOM_MAP,
  // Romance, Betrayal & Family Drama
  '备胎': 'មនុស្សរង់ចាំ',
  '白莲花': 'ស្រីធ្វើខ្លួនស្លូត',
  '舔狗': 'មនុស្សតាមអង្វរគេ',
  '海王': 'មនុស្សសាវ៉ា',
  '脚踏两条船': 'លួចទាក់ទងពីរនាក់',
  '心疼': 'អាណិតឈឺចិត្ត',
  '撒娇': 'ធ្វើឫកគួរឲ្យស្រឡាញ់',
  '傲娇': 'រឹងមាត់ទន់ចិត្ត',
  '宠妻': 'តាមចិត្តប្រពន្ធ',
  '破镜重圆': 'ត្រូវគ្នាវិញ',
  '门当户对': 'គ្រួសារសមគ្នា',
  '吃软饭': 'រស់ពឹងស្រី',
  '小白脸': 'ប្រុសពឹងស្រី',
  '母胎单身': 'អត់ធ្លាប់មានសង្សារ',
  '社死': 'ខ្មាសគេចង់ជ្រែកដី',
  '我上辈子肯定欠她的': 'ជាតិមុនខ្ញុំជំពាក់នាងហើយ',
  '拿我撒气': 'មកជះកំហឹងលើខ្ញុំ',
  '在楼下等你': 'ចាំនៅខាងក្រោម',
  // Revenge, Face-Slapping, Rich CEO & Power Moves
  '看不起人': 'មើលងាយគេ',
  '狗眼看人低': 'មើលមនុស្សតែសម្បកក្រៅ',
  '不知好歹': 'មិនស្គាល់ខុសត្រូវ',
  '自取其辱': 'រករឿងខ្មាសខ្លួនឯង',
  '搬起石头砸自己的脚': 'ធ្វើបាបគេត្រូវខ្លួនឯងវិញ',
  '等着瞧': 'ចាំមើលទៅ!',
  '你给我等着': 'ឯងចាំមើលអញ!',
  '走着瞧': 'ចាំមើលចុះ!',
  '不自量力': 'មិនស្គាល់សមត្ថភាពខ្លួន',
  '异想天开': 'ស្រមើស្រមៃពេកហើយ',
  '白日做梦': 'យល់សប្តិទាំងថ្ងៃ',
  '穷鬼': 'អាអ្នកក្រ',
  '土包子': 'អ្នកស្រែឆោត',
  '装逼': 'ធ្វើឬកអួត',
  '有眼无珠': 'មានភ្នែកអត់មើលឃើញ',
  '悔不当初': 'ស្ដាយក្រោយហួសពេល',
  '求之不得': 'ចង់បានមិនទាន់ផង',
  '拿钱砸人': 'យកលុយគប់មុខ',
  '奉陪到底': 'កំដរដល់ទីបញ្ចប់',
  // School, Youth & Comedy
  '学霸': 'សិស្សពូកែ',
  '学渣': 'សិស្សខ្សោយ',
  '摸鱼': 'លួចខ្ជិល',
  '开挂': 'ឡូយហួសហេតុ',
  '笑死我了': 'សើចចង់ដាច់ពោះ',
  '服气了没': 'ព្រមចុះចាញ់អត់?',
  '没眼看': 'មើលអត់កើត',
  '尴尬': 'ខ្មាសអៀនពិបាកមើល',
  '塑料姐妹': 'មិត្តក្លែងក្លាយ',
  '吃瓜': 'ចាំមើលរឿងគេ',
  '躺平': 'ដេកស្ងៀមអត់ខ្វល់',
  '内卷': 'ប្រណាំងគ្នាពេក',
  '破防了': 'ចុកចាប់បាត់',
  '嘴硬': 'មាត់រឹង',
  '社恐': 'ខ្មាសមនុស្ស',
  '显眼包': 'មនុស្សលេចធ្លោឆ្កួតៗ',
  '放屁': 'និយាយផ្តេសផ្តាស!',
  '胡说八道': 'និយាយឡប់ៗ',
  '少废话': 'កុំនិយាយច្រើន!',
  // Xianxia / Wuxia / Action
  '找死': 'ចង់ងាប់មែន!',
  '不知死活': 'មិនខ្លាចងាប់',
  '得罪': 'ធ្វើឱ្យខឹង',
  '手下留情': 'ប្រណីដៃផង',
  '刀下留人': 'ឈប់សម្លាប់សិន!',
  '告辞': 'លាសិនហើយ',
  '江湖': 'ពិភពគុន',
  '四两拨千斤': 'ទន់ឈ្នះរឹង',
  '以卵击石': 'យកពងបុកថ្ម',
  '破财消灾': 'អស់លុយដោះគ្រោះ',
  '自作孽不可活': 'ធ្វើអាក្រក់ទទួលអាក្រក់',
  '大难临头': 'គ្រោះធំមកដល់ហើយ',
  // Threats, Comfort & Everyday Expressions
  '没办法': 'គ្មានផ្លូវទេ',
  '算了': 'ទុកចោលទៅ',
  '别装了': 'កុំធ្វើពុត!',
  '关你什么事': 'រឿងអីរបស់ឯង!',
  '闭嘴': 'បិទមាត់!',
  '滚开': 'ទៅឱ្យឆ្ងាយ!',
  '你疯了吗': 'ឆ្កួតហើយមែនអ្ហេ?!',
  '完了': 'ចប់បាត់!',
  '完蛋了': 'ចប់ហើយ ងាប់ហើយ!',
  '吓死我了': 'ភ័យចង់គាំងបេះដូង!',
  '没事': 'មិនអីទេ',
  '别怕': 'កុំភ័យ',
  '有我在': 'មានខ្ញុំនៅ!',
  '别想太多': 'កុំគិតច្រើន',
  '一切都会好起来的': 'អ្វីៗនឹងល្អវិញ',
  '交给我': 'ទុកឱ្យខ្ញុំ!',
  '真香': 'ថាអត់ ឥឡូវចូលចិត្តវិញ!',
  '活该': 'សមមុខហើយ!',
  '活腻了': 'រស់ធុញហើយមែន?',
  '多管闲事': 'ចេះដឹងរឿងគេពេក',
  '少来这套': 'កុំមកលេងស្នៀតនេះ!',
  '想得美': 'កុំសង្ឃឹម!',
  '没门': 'គ្មានផ្លូវ!',
  '拉倒吧': 'កុំមកនិយាយ!',
  '怎么可能': 'មិនអាចទៅរួច!',
  '随便你': 'តាមតែឯង!',
  '无所谓': 'អត់ខ្វល់!',
  '说正经的': 'និយាយមែនទែន!',
  '混蛋': 'អាចង្រៃ!',
  '动手': 'វាយ/ចុះដៃ',
});

// ---------------------------------------------------------------------------
// Stiff / Bookish Khmer -> Natural Spoken Khmer Replacements (196 entries)
// ---------------------------------------------------------------------------

const SPOKEN_KHMER_REPLACEMENTS = Object.freeze([
  // 2A. Actions & Daily Life (24)
  { bookish: 'បរិភោគ', spoken: 'ញ៉ាំ / ហូប', note: 'News/health-ad Khmer' },
  { bookish: 'ទទួលទាន', spoken: 'ញ៉ាំ / ហូប', note: 'Formal dining verb' },
  { bookish: 'ពិសា', spoken: 'ញ៉ាំ / ផឹក', note: 'Keep only for elders/formal', unsafeIfContext: 'elder_formal' },
  { bookish: 'ធ្វើដំណើរ', spoken: 'ទៅ / ដើរ / ជិះ', note: 'Casual travel' },
  { bookish: 'វិលត្រឡប់', spoken: 'មកវិញ / ទៅវិញ', note: 'Drop វិល' },
  { bookish: 'ចាកចេញ', spoken: 'ចេញទៅ / ទៅបាត់', note: 'Match urgency' },
  { bookish: 'ស្វែងរក', spoken: 'រក / ដើររក', note: 'Drop ស្វែង' },
  { bookish: 'ប្រើប្រាស់', spoken: 'ប្រើ', note: 'Drop ប្រាស់' },
  { bookish: 'ទទួលយក', spoken: 'យក / ព្រម', note: 'Gift vs agree' },
  { bookish: 'ផ្តល់ឱ្យ', spoken: 'ឱ្យ / ឲ្យ / ជូន', note: 'ជូន for elders/VIP' },
  { bookish: 'ទិញយក', spoken: 'ទិញ', note: 'Drop redundant យក' },
  { bookish: 'រៀបចំ', spoken: 'ត្រៀម / រៀប', note: 'Keep រៀបចំ for event/room', unsafeIfContext: 'event_room' },
  { bookish: 'សម្អាត', spoken: 'បោស / ជូត / លាង', note: 'Concrete verb wins' },
  { bookish: 'ស្នាក់នៅ', spoken: 'នៅ / គេង', note: 'Hotel stay OK once', unsafeIfContext: 'hotel' },
  { bookish: 'សម្រាក', spoken: 'គេង / ដេក', note: 'Use សម្រាក only for take a break', unsafeIfContext: 'rest_break' },
  { bookish: 'ភ្ញាក់ដឹងខ្លួន', spoken: 'ភ្ញាក់ / ដឹងខ្លួន', note: 'Keep short' },
  { bookish: 'ស្លៀកពាក់', spoken: 'ស្លៀក / ពាក់', note: 'Specific garment' },
  { bookish: 'រៀបការ', spoken: 'ការ', note: 'Casual speech' },
  { bookish: 'បើកបរ', spoken: 'បើកឡាន / បើក', note: 'Drop បរ' },
  { bookish: 'ទាក់ទង', spoken: 'តេ / ទូរស័ព្ទ / ឆាត', note: 'Phone call', unsafeIfContext: 'romantic_entanglement' },
  { bookish: 'ផ្ញើសារ', spoken: 'ឆាត / ផ្ញើសារ', note: 'Both spoken' },
  { bookish: 'បញ្ចប់', spoken: 'ចប់ / រួច', note: 'Finish task' },
  { bookish: 'ចាប់ផ្តើម', spoken: 'តោះ / ចាំ / ចាប់ផ្ដើម', note: 'Action start' },
  { bookish: 'រង់ចាំ', spoken: 'ចាំ', note: 'Casual wait' },
  { bookish: 'ជួសជុល', spoken: 'ជួស / ធ្វើវិញ', note: 'Casual fix' },
  // 2B. Speech & Communication Verbs (18)
  { bookish: 'សន្ទនា', spoken: 'និយាយគ្នា / ជជែក', note: 'Bookish dialogue noun/verb' },
  { bookish: 'ពិភាក្សា', spoken: 'ជជែក / ប្រជុំ', note: 'Business meeting -> ប្រជុំ' },
  { bookish: 'ថ្លែង', spoken: 'និយាយ / ថា', note: 'News verb' },
  { bookish: 'មានប្រសាសន៍', spoken: 'និយាយ / ថា', note: 'VIP speech only', unsafeIfContext: 'vip_speech' },
  { bookish: 'សួរនាំ', spoken: 'សួរ', note: 'Drop នាំ' },
  { bookish: 'ឆ្លើយតប', spoken: 'ឆ្លើយ / ត', note: 'Message reply -> តប' },
  { bookish: 'ពន្យល់', spoken: 'ប្រាប់ / បកស្រាយ', note: 'Keep short in dialogue' },
  { bookish: 'ទទួលស្គាល់', spoken: 'ព្រម / ទទួលខុស', note: 'Admit fault' },
  { bookish: 'បដិសេធ', spoken: 'ប្រកែក / មិនព្រម / អត់ព្រម', note: 'Spoken refusal' },
  { bookish: 'សន្យា', spoken: 'ធានា / និយាយពិត / សន្យា', note: 'Casual promise' },
  { bookish: 'សរសើរ', spoken: 'អួត / សរសើរ', note: 'Sarcastic praise -> អួត' },
  { bookish: 'រិះគន់', spoken: 'ថាឱ្យ / ស្ដីឱ្យ / ជេរ', note: 'Direct rebuke' },
  { bookish: 'និយាយកុហក', spoken: 'កុហក / បោក', note: 'Drop និយាយ' },
  { bookish: 'ផ្ដាំផ្ញើ', spoken: 'ផ្ដាំ', note: 'Shorten' },
  { bookish: 'បញ្ជាក់', spoken: 'ប្រាប់ច្បាស់ / សួរឱ្យច្បាស់', note: 'Office OK', unsafeIfContext: 'office' },
  { bookish: 'អង្វរករ', spoken: 'អង្វរ / សុំអង្វរ', note: 'Shorten' },
  { bookish: 'ជេរប្រមាថ', spoken: 'ជេរ / មើលងាយ', note: 'Direct' },
  { bookish: 'ស្បថសច្ចា', spoken: 'ស្បថ', note: 'Shorten' },
  { bookish: 'ផ្សព្វផ្សាយ', spoken: 'ដើរនិយាយ / និយាយប្រាប់គេ', note: 'PR/news keeps it', unsafeIfContext: 'news_pr' },
  // 2C. Movement & Spatial (16)
  { bookish: 'ទៅកាន់', spoken: 'ទៅ', note: 'Drop កាន់' },
  { bookish: 'មកកាន់', spoken: 'មក', note: 'Drop កាន់' },
  { bookish: 'នៅក្នុង', spoken: 'ក្នុង / នៅ', note: 'Drop redundant word' },
  { bookish: 'នៅខាងក្រៅ', spoken: 'ខាងក្រៅ / ក្រៅ', note: 'Short cue' },
  { bookish: 'ឆ្ពោះទៅកាន់', spoken: 'ទៅ / តម្រង់ទៅ', note: 'Action pace' },
  { bookish: 'រត់គេចខ្លួន', spoken: 'រត់ / ដាក់មេប្រូច', note: 'Comedy -> ដាក់មេប្រូច' },
  { bookish: 'ដេញតាម', spoken: 'ដេញ / តាម', note: 'Short cue' },
  { bookish: 'ឡើងទៅលើ', spoken: 'ឡើង / ឡើងលើ', note: 'Drop duplicate direction' },
  { bookish: 'ចុះទៅក្រោម', spoken: 'ចុះ / ចុះក្រោម', note: 'Drop duplicate direction' },
  { bookish: 'ចូលមកខាងក្នុង', spoken: 'ចូលមក / ចូល', note: 'Short cue' },
  { bookish: 'ចេញទៅខាងក្រៅ', spoken: 'ចេញទៅ / ចេញ', note: 'Anger -> ចេញទៅភ្លាម!' },
  { bookish: 'ដួលសន្លប់', spoken: 'សន្លប់ / ដួល', note: 'Pick dominant' },
  { bookish: 'ងើបឈរឡើង', spoken: 'ក្រោក / ឈរ', note: 'Action command' },
  { bookish: 'ដើរថយក្រោយ', spoken: 'ថយ / ថយក្រោយ', note: 'Urgent' },
  { bookish: 'ឈប់ដំណើរ', spoken: 'ឈប់ / ស្ងៀម', note: 'Urgent' },
  { bookish: 'មកដល់ទីនេះ', spoken: 'មកដល់ហើយ / ដល់ហើយ', note: 'Drop ទីនេះ' },
  // 2D. Thinking, Knowing & Decisions (14)
  { bookish: 'យល់ឃើញថា', spoken: 'គិតថា / ឃើញថា', note: 'Essay phrasing' },
  { bookish: 'សម្រេចចិត្ត', spoken: 'សម្រេច / គិតច្បាស់', note: 'Keep full in big drama', unsafeIfContext: 'big_drama' },
  { bookish: 'ពិចារណា', spoken: 'គិត / គិតមើល', note: 'Casual thinking' },
  { bookish: 'សន្និដ្ឋាន', spoken: 'ទាយ / គិតថា', note: 'Detective OK', unsafeIfContext: 'crime_legal' },
  { bookish: 'ភ្លេចភ្លាំង', spoken: 'ភ្លេច / ភ្លេចបាត់', note: 'Drop redundant' },
  { bookish: 'ចងចាំ', spoken: 'ចាំ', note: 'Casual memory' },
  { bookish: 'យល់ស្រប', spoken: 'ព្រម / បាន / អើ', note: 'No Latin ok' },
  { bookish: 'ដឹងឮ', spoken: 'ដឹង', note: 'Drop ឮ' },
  { bookish: 'សង្ស័យ', spoken: 'ឆ្ងល់ / ស្មាន', note: 'Keep for suspicion', unsafeIfContext: 'suspicion' },
  { bookish: 'យល់ច្រឡំ', spoken: 'ច្រឡំ / យល់ខុស', note: 'Short' },
  { bookish: 'ទទួលជ្រាប', spoken: 'ដឹងហើយ / យល់ហើយ', note: 'Palace formal only', unsafeIfContext: 'historical_palace' },
  { bookish: 'កំណត់សម្គាល់', spoken: 'ចំណាំ / មើល', note: 'Essay wording' },
  { bookish: 'ប៉ាន់ស្មាន', spoken: 'ស្មាន / ទាយ', note: 'Short spoken' },
  { bookish: 'ដោះស្រាយ', spoken: 'រកវិធី / ដោះ', note: 'Keep full for problem solving', unsafeIfContext: 'problem_solving' },
  // 2E. Emotions & Reactions (22)
  { bookish: 'ខឹងសម្បា', spoken: 'ខឹង / ខឹងដល់ក', note: 'Literary សម្បា' },
  { bookish: 'សប្បាយរីករាយ', spoken: 'សប្បាយចិត្ត / អរ', note: 'Redundant pair' },
  { bookish: 'ព្រួយបារម្ភ', spoken: 'បារម្ភ / ភ័យ', note: 'Drop ព្រួយ' },
  { bookish: 'ភ័យខ្លាច', spoken: 'ភ័យ / ខ្លាច', note: 'Pick one' },
  { bookish: 'តក់ស្លុត', spoken: 'ភ្ញាក់ / ភ្ញាក់ព្រើត / ស្រឡាំងកាំង', note: 'Casual shock' },
  { bookish: 'អស់កម្លាំងចិត្ត', spoken: 'ហត់ចិត្ត / ធុញ / អស់សង្ឃឹម', note: 'Do NOT replace អស់សង្ឃឹម' },
  { bookish: 'ធុញទ្រាន់', spoken: 'ធុញ / ធុញណាស់!', note: 'Campus/comedy -> ធុញម៉្លេះ!' },
  { bookish: 'ខ្មាសអៀន', spoken: 'អៀន / ខ្មាសគេ', note: 'Teasing/embarrassment' },
  { bookish: 'ខកចិត្ត', spoken: 'អន់ចិត្ត / ខកចិត្ត', note: 'Both natural' },
  { bookish: 'សោកសៅ', spoken: 'ពិបាកចិត្ត / ឈឺចិត្ត', note: 'Avoid poetic សោកសៅ' },
  { bookish: 'ទុក្ខព្រួយ', spoken: 'កើតទុក្ខ / ពិបាកចិត្ត', note: 'Poetic pair' },
  { bookish: 'សោកស្តាយ', spoken: 'ស្ដាយ / ស្ដាយណាស់', note: 'Shorten' },
  { bookish: 'ច្រណែននិន្ទា', spoken: 'ច្រណែន / ប្រចណ្ឌ', note: 'Romance jealousy = ប្រចណ្ឌ' },
  { bookish: 'ស្អប់ខ្ពើម', spoken: 'ស្អប់ / ខ្ពើម', note: 'Pick dominant' },
  { bookish: 'រំភើបចិត្ត', spoken: 'រំភើប / អរណាស់', note: 'Drop ចិត្ត' },
  { bookish: 'មានអារម្មណ៍ថា', spoken: 'ដូចជា / មើលទៅ', note: 'Literal Chinese feel calque' },
  { bookish: 'គ្មានអារម្មណ៍', spoken: 'អត់ចង់ / គ្មានចិត្ត', note: 'Idiomatic bored' },
  { bookish: 'ចាប់អារម្មណ៍', spoken: 'ចូលចិត្ត / ត្រូវចិត្ត', note: 'Crush/romance' },
  { bookish: 'អរគុណខ្លាំងណាស់', spoken: 'អរគុណណាស់ / អរគុណច្រើន', note: 'Drop ខ្លាំង' },
  { bookish: 'សូមអភ័យទោស', spoken: 'សុំទោស', note: 'Modern casual; palace exempt', unsafeIfContext: 'historical_palace' },
  { bookish: 'មិនគួរឱ្យជឿ', spoken: 'មិនអាចទៅរួច! / ជឿអត់បាន!', note: 'Keep punchy' },
  { bookish: 'មានទំនុកចិត្ត', spoken: 'ជឿជាក់ / ទុកចិត្ត', note: 'Shorten' },
  { bookish: 'កោតសរសើរ', spoken: 'សរសើរ / ពូកែមែន / ឡូយមែន', note: 'Spoken hype' },
  // 2F. Conflict, Fight, Insult & Revenge (18)
  { bookish: 'មនុស្សទុច្ចរិត', spoken: 'អាចង្រៃ / អាថោកទាប / អាឡប់', note: 'Textbook insult' },
  { bookish: 'ទទួលបរាជ័យ', spoken: 'ចាញ់ / ចប់បាត់', note: 'Never essay phrasing in fight' },
  { bookish: 'ទទួលជ័យជម្នះ', spoken: 'ឈ្នះ / ឈ្នះហើយ', note: 'Never essay phrasing' },
  { bookish: 'ធ្វើសកម្មភាព', spoken: 'វាយ / ចុះដៃ / ចាត់ការ', note: 'Fight context' },
  { bookish: 'ប្រើដៃធ្វើសកម្មភាព', spoken: 'វាយគ្នា / លើកដៃ', note: 'Fight context' },
  { bookish: 'ជួយសង្គ្រោះ', spoken: 'ជួយ / ជួយផង', note: 'Keep in real ER/drowning/fire!', unsafeIfContext: 'real_life_saving' },
  { bookish: 'បំផ្លិចបំផ្លាញ', spoken: 'បំផ្លាញ / កម្ទេច', note: 'Drop reduplication' },
  { bookish: 'ការសងសឹក', spoken: 'សងសឹក', note: 'Use verb form' },
  { bookish: 'បញ្ឈប់', spoken: 'ឈប់ / បានហើយ / កុំវាយ', note: 'Urgent command' },
  { bookish: 'គំរាមកំហែង', spoken: 'គំរាម / បន្លាច', note: 'Shorten' },
  { bookish: 'ឃាត់ឃាំង', spoken: 'ឃាត់ / កុំឱ្យ', note: 'Drop formal pair' },
  { bookish: 'សម្លាប់ចោល', spoken: 'សម្លាប់', note: 'Redundant ចោល' },
  { bookish: 'ធ្វើទារុណកម្ម', spoken: 'ធ្វើបាប / វាយដំ', note: 'Keep only torture scene', unsafeIfContext: 'torture' },
  { bookish: 'បោកប្រាស់', spoken: 'បោក / បន្លំ', note: 'Drop ប្រាស់' },
  { bookish: 'មនុស្សល្ងីល្ងើ', spoken: 'អាល្ងង់ / អាភ្លើ', note: 'Dialogue punch' },
  { bookish: 'មនុស្សអាក្រក់', spoken: 'អាខូច / អាចង្រៃ', note: 'Insult tone' },
  { bookish: 'គ្មានប្រយោជន៍', spoken: 'គ្មានបានការ / អត់ប្រយោជន៍', note: 'Arrogant villain tone' },
  { bookish: 'ដាក់ទោស', spoken: 'ផាក / ពិន័យ / ប្រដៅ', note: 'Street -> ប្រដៅ' },
  // 2G. Romance & Relationships (12)
  { bookish: 'គូស្នេហ៍', spoken: 'សង្សារ / ប្ដីប្រពន្ធ', note: 'Casual talking' },
  { bookish: 'ភរិយា', spoken: 'ប្រពន្ធ', note: 'Palace/formal OK', unsafeIfContext: 'historical_palace' },
  { bookish: 'ស្វាមី', spoken: 'ប្តី', note: 'Palace/formal OK', unsafeIfContext: 'historical_palace' },
  { bookish: 'អតីតគូស្នេហ៍', spoken: 'សង្សារចាស់', note: 'Spoken' },
  { bookish: 'បញ្ចប់ទំនាក់ទំនង', spoken: 'បែកគ្នា', note: 'Breakup' },
  { bookish: 'រួមរស់ជាមួយគ្នា', spoken: 'នៅជាមួយគ្នា', note: 'Couple' },
  { bookish: 'មានទំនាក់ទំនងស្នេហា', spoken: 'ស្រឡាញ់គ្នា / ទាក់ទងគ្នា', note: 'Everyday; keep noun ស្នេហា safe' },
  { bookish: 'លែងលះ', spoken: 'លែងគ្នា', note: 'Short casual' },
  { bookish: 'សារភាពស្នេហ៍', spoken: 'សារភាព / ប្រាប់ថាស្រឡាញ់', note: 'Campus/romance' },
  { bookish: 'ក្បត់ចិត្ត', spoken: 'ក្បត់ / មានស្រី / មានប្រុស', note: 'Infidelity' },
  { bookish: 'ការណាត់ជួប', spoken: 'ណាត់ជួប / ដើរលេង', note: 'Drop ការ' },
  { bookish: 'ជួបជុំ', spoken: 'ត្រូវគ្នាវិញ / ជួបគ្នាវិញ', note: 'Couple reconcile' },
  // 2H. School & Campus (10)
  { bookish: 'សិស្សានុសិស្ស', spoken: 'សិស្សៗ / មិត្តរួមថ្នាក់', note: 'Formal broadcast word' },
  { bookish: 'សាស្ត្រាចារ្យ', spoken: 'លោកគ្រូ / អ្នកគ្រូ / គ្រូ', note: 'Keep only for prof', unsafeIfContext: 'university_prof' },
  { bookish: 'ការប្រឡង', spoken: 'ប្រឡង', note: 'Verb form' },
  { bookish: 'កិច្ចការផ្ទះ', spoken: 'លំហាត់', note: 'Casual school' },
  { bookish: 'ធ្វើបាបសិស្ស', spoken: 'រករឿង / ធ្វើបាប', note: 'Campus bullying' },
  { bookish: 'បណ្តេញចេញពីសាលា', spoken: 'ដេញចេញពីសាលា', note: 'Drop បណ្តេញ' },
  { bookish: 'សាកលវិទ្យាល័យ', spoken: 'សាលា / មហាវិទ្យាល័យ', note: 'Keep full first mention only' },
  { bookish: 'បរិវេណសាលា', spoken: 'ក្នុងសាលា / សាលា', note: 'Too literary' },
  { bookish: 'ស្និទ្ធស្នាល', spoken: 'ជិតស្និទ្ធ / ស្និទ្ធ', note: 'Short' },
  { bookish: 'បរាជ័យក្នុងការប្រឡង', spoken: 'ធ្លាក់ / ប្រឡងធ្លាក់', note: 'Instant spoken' },
  // 2I. Corporate / Office / Money (12)
  { bookish: 'ទឹកប្រាក់', spoken: 'លុយ', note: 'Contract/bank keeps it', unsafeIfContext: 'bank_contract' },
  { bookish: 'ប្រាក់បៀវត្សរ៍', spoken: 'ប្រាក់ខែ', note: 'Everyday salary' },
  { bookish: 'ប្រាក់ចំណូល', spoken: 'លុយចូល / រកបាន', note: 'Pitch keeps ចំណូល', unsafeIfContext: 'business_pitch' },
  { bookish: 'លុយកាក់', spoken: 'លុយ', note: 'Drop កាក់' },
  { bookish: 'បណ្តេញចេញពីការងារ', spoken: 'ដេញចេញ / បញ្ឈប់', note: 'Short' },
  { bookish: 'ដាក់ពាក្យលាឈប់', spoken: 'លាឈប់ / ឈប់ធ្វើការ', note: 'Casual' },
  { bookish: 'ធ្វើការប្រជុំ', spoken: 'ប្រជុំ', note: 'Drop auxiliary ធ្វើការ' },
  { bookish: 'ចុះហត្ថលេខា', spoken: 'ស៊ីញ៉េ', note: 'Universal spoken Khmer' },
  { bookish: 'ផ្ទេរប្រាក់', spoken: 'វេរលុយ / ផ្ទេរលុយ', note: 'Instant spoken' },
  { bookish: 'វិនិយោគ', spoken: 'ដាក់លុយ', note: 'CEO pitch keeps វិនិយោគ', unsafeIfContext: 'ceo_finance' },
  { bookish: 'ទទួលខុសត្រូវ', spoken: 'ទទួលខុស / ដឹងខ្លួន', note: 'Keep for big liability', unsafeIfContext: 'legal_liability' },
  { bookish: 'សហការ', spoken: 'ធ្វើជាមួយគ្នា / រួមគ្នា', note: 'Corporate keeps សហការ', unsafeIfContext: 'corporate' },
  // 2J. Medical / Police / Legal & Family (16)
  { bookish: 'ព្យាបាលជំងឺ', spoken: 'ព្យាបាល / មើលជំងឺ', note: 'Drop ជំងឺ if clear' },
  { bookish: 'ទទួលមរណភាព', spoken: 'ស្លាប់ / ទៅបាត់', note: 'News uses មរណភាព' },
  { bookish: 'អនិច្ចកម្ម', spoken: 'ស្លាប់ / បាត់បង់ជីវិត', note: 'News/obituary' },
  { bookish: 'រងរបួស', spoken: 'របួស / ត្រូវរបួស', note: 'Short' },
  { bookish: 'សមត្ថកិច្ច', spoken: 'ប៉ូលិស', note: 'News uses សមត្ថកិច្ច' },
  { bookish: 'មន្ត្រីនគរបាល', spoken: 'ប៉ូលិស', note: 'News/formal' },
  { bookish: 'ចាប់ខ្លួន', spoken: 'ចាប់ / ចាប់ដាក់គុក', note: 'Urgent' },
  { bookish: 'ពន្ធនាគារ', spoken: 'គុក', note: 'Everyday drama' },
  { bookish: 'មាតាបិតា', spoken: 'ម៉ាក់ប៉ា / ម៉ែពុក', note: 'Never in modern home' },
  { bookish: 'បងប្អូនជីដូនមួយ', spoken: 'បងជីដូនមួយ / ប្អូនជីដូនមួយ', note: 'Natural' },
  { bookish: 'កូនប្រសាស្រី', spoken: 'កូនប្រសា', note: 'Concise' },
  { bookish: 'លំនៅឋាន', spoken: 'ផ្ទះ', note: 'Formal -> spoken' },
  { bookish: 'អាហារពេលល្ងាច', spoken: 'បាយល្ងាច', note: 'Classic spoken' },
  { bookish: 'អាហារពេលព្រឹក', spoken: 'បាយព្រឹក', note: 'Everyday' },
  { bookish: 'សម្លៀកបំពាក់', spoken: 'ខោអាវ / ឈុត', note: 'Everyday' },
  { bookish: 'ភស្តុតាង', spoken: 'ភស្តុតាង / មូលដ្ឋាន', note: 'Crime/court OK', unsafeIfContext: 'crime_legal' },
  // 2K. Adjectives, Modifiers & Comedy/Horror (18)
  { bookish: 'មានអត្ថន័យ', spoken: 'សំខាន់ / មានប្រយោជន៍', note: 'Cut fluff' },
  { bookish: 'យ៉ាងស្រស់ស្អាត', spoken: 'ស្អាតណាស់ / ស្អាតម្ល៉េះ', note: 'Spoken' },
  { bookish: 'យ៉ាងលឿន', spoken: 'លឿន / លឿនៗ', note: 'Action' },
  { bookish: 'យ៉ាងស្ងប់ស្ងាត់', spoken: 'ស្ងាត់ៗ / ស្ងៀមៗ', note: 'Horror/stealth' },
  { bookish: 'គួរឱ្យរំខាន', spoken: 'រំខាន / ធុញ', note: 'Short' },
  { bookish: 'គួរឱ្យអាម៉ាស់', spoken: 'ខ្មាសគេ / អាម៉ាស់មុខ', note: 'Natural' },
  { bookish: 'គួរឱ្យភ័យខ្លាច', spoken: 'គួរឱ្យខ្លាច / ព្រឺសម្បុរ', note: 'Keep គួរឱ្យខ្លាច natural' },
  { bookish: 'គួរឱ្យអស់សំណើច', spoken: 'កំប្លែងម៉្លេះ / ចង់សើច', note: 'Comedy' },
  { bookish: 'អស្ចារ្យណាស់', spoken: 'ឡូយម៉ាច់ / អេមម៉្លេះ / កប់', note: 'Campus/action hype' },
  { bookish: 'មិនល្អ', spoken: 'អន់ / មិនកើត', note: 'Match tone' },
  { bookish: 'ច្បាស់លាស់', spoken: 'ច្បាស់', note: 'Drop លាស់' },
  { bookish: 'ធ្ងន់ធ្ងរ', spoken: 'មែនទែន / ពិតប្រាកដ', note: 'Only when translating serious tone, not real danger', unsafeIfContext: 'medical_danger' },
  { bookish: 'អាថ៌កំបាំង', spoken: 'មិនធម្មតា / សម្ងាត់', note: 'Keep for mystery', unsafeIfContext: 'horror_mystery' },
  { bookish: 'យ៉ាងរហ័ស', spoken: 'រហ័ស / ភ្លាម / ឆាប់', note: 'Action pace' },
  { bookish: 'ភ្លាមៗតែម្តង', spoken: 'ភ្លាម / ភ្លាមៗ', note: 'Trim' },
  { bookish: 'ទាំងស្រុង', spoken: 'ទាំងអស់ / សុទ្ធ / ដាច់', note: 'Short' },
  { bookish: 'ខាងមុខនេះ', spoken: 'ខាងមុខ / មុខនេះ', note: 'Trim' },
  { bookish: 'បន្តបន្ទាប់', spoken: 'ជាប់ៗគ្នា / ម្ដងមួយៗ', note: 'Natural' },
  // Key Tier-A / Grammar Connectors & Starters (14)
  { bookish: 'ហេតុអ្វីបានជា', spoken: 'ម៉េចបាន / ម៉េច', note: 'Never spoken' },
  { bookish: 'យ៉ាងណាក៏ដោយ', spoken: 'ទោះម៉េចក៏ដោយ / តែ', note: 'Essay connector' },
  { bookish: 'ទោះបីជា', spoken: 'ទោះ...ក៏', note: 'Formal concessive' },
  { bookish: 'ប្រសិនបើ', spoken: 'បើ / បើសិន', note: 'Formal conditional' },
  { bookish: 'ក្នុងករណីដែល', spoken: 'បើ / ក្រែងលោ', note: 'Legal/spec Khmer' },
  { bookish: 'ដោយសារតែ', spoken: 'ព្រោះ / មកពី', note: 'Formal causal' },
  { bookish: 'ដូច្នេះហើយ', spoken: 'ចឹងហើយ / អីចឹង', note: 'Essay connector' },
  { bookish: 'ទន្ទឹមនឹងនេះ', spoken: 'ហើយ / ថែមទាំង', note: 'News anchor Khmer' },
  { bookish: 'លើសពីនេះទៅទៀត', spoken: 'ថែមទាំង / ម្យ៉ាងទៀត', note: 'News anchor Khmer' },
  { bookish: 'ផ្ទុយទៅវិញ', spoken: 'តែ...វិញ', note: 'Essay connector' },
  { bookish: 'ម្យ៉ាងវិញទៀត', spoken: 'ម្យ៉ាងទៀត', note: 'Essay connector' },
  { bookish: 'នេះគឺជា', spoken: 'នេះជា', note: 'Cleft calque' },
  { bookish: 'វាគឺជា', spoken: 'វាជា', note: 'Cleft calque' },
  { bookish: 'យ៉ាងដូចម្តេច', spoken: 'យ៉ាងម៉េច / ម៉េច', note: 'Archaic interrogative' },
  { bookish: 'អ្នកទាំងឡាយ', spoken: 'អ្នករាល់គ្នា / ពួកអ្នក', note: 'Formal address' },
  { bookish: 'បុគ្គល', spoken: 'មនុស្ស', note: 'Do NOT touch បុគ្គលិក!', unsafeIfContext: 'staff_employee' },
]);

// ---------------------------------------------------------------------------
// Live Spoken Khmer Particles, Questions & Gender-Locked Answers
// ---------------------------------------------------------------------------

const SPOKEN_KHMER_PARTICLES = Object.freeze({
  emotionGroups: Object.freeze({
    teasing_playful: ['ហា', 'ណា', 'ហ្នឹង', 'នែ៎', 'វើយ', 'តើ!'],
    arrogant_mocking: ['ហ្អេ?', 'ហា?', 'ផង', 'ម្ល៉េះ', 'សោះ'],
    angry_scolding: ['ហា?!', 'អ្ហេ?!', 'វើយ!', 'ភ្លាម!', 'ហ្អែង', 'អញ', 'សោះ!'],
    shocked_disbelief: ['ហា៎?!', 'មែនអ្ហេ?!', 'ស្អីគេ?!', 'យី!', 'ហ៊ឹ!', 'អុញ!'],
    pleading_begging: ['ផង', 'ណា', 'អី', 'ទៅ', 'ម៉ោ'],
    flirty_warm: ['ណា', 'ហ្នឹង', 'តើ', 'អី'],
    sarcastic_dry: ['តើ!', 'ដល់កហើយ', 'ម៉្លេះ', 'សោះ', 'អូយ'],
    comedy_exaggerated: ['វើយ!', 'បាត់!', 'ងាប់ហើយ!', 'ចប់បាត់!', 'ម៉ាច់!', 'កប់!'],
    scared_panicked: ['អើយ!', 'ផង!', 'លឿន!', 'វើយ!'],
    hurt_sad: ['អត់?', 'សោះ', 'ហើយ', 'ទៅ', 'អី', 'ណា'],
    boasting_confident: ['ហើយ', 'តែម្ដង', 'តើ!', 'កុំភ័យ', 'ចាំមើល'],
    skeptical_suspicious: ['មែនអត់?', 'មែនហ្អេ?', 'ហ្អី?', 'ចឹងហ្អេ?', 'ស្អី?'],
    urging_impatient: ['ទៅ!', 'ឡើង!', 'ម៉ោ!', 'លឿន!', 'មើល!', 'តោះ!'],
    trailing_thought: ['ហ្នឹង', 'មើលទៅ', 'ទេដឹង', 'ចឹងហ្អេ'],
    filler_quick_replies: ['អ៊ឹម', 'អូ៎', 'អា៎', 'ហ៊ឹស', 'អើ', 'យី', 'អុញ', 'អាឡូ', 'នែ៎'],
  }),
  allowedQuestionEndings: Object.freeze([
    'ទេ?', 'អត់?', 'ដែរអត់?', 'បានអត់?', 'មែនអត់?', 'មែនទេ?', 'មែនហ្អេ?',
    'ហ្អេ?', 'អ្ហេ?', 'ហ្អី?', 'អី?', 'ចឹងហ្អេ?', 'ហ្នឹង?', 'ទេដឹង?', 'ហា?',
  ]),
  allowedWhQuestions: Object.freeze([
    'ស្អីគេ?', 'ស្អីហ្នឹង?', 'ម៉េច?', 'ម៉េចហ្នឹង?', 'យ៉ាងម៉េច?', 'ណា?',
    'នៅណា?', 'ទៅណា?', 'អ្នកណា?', 'អង្កាល់?', 'ពេលណា?', 'ប៉ុន្មាន?',
  ]),
  bannedQuestionEndings: Object.freeze([
    'ឬ?', 'មែនឬ?', 'ឬទេ?', 'តើ...ឬ?', 'ហ្ទេស?', 'ហ្តេស?', 'ហដេស?',
  ]),
  answers: Object.freeze({
    male: Object.freeze(['បាទ', 'បាទបង', 'បាទលោកប្រធាន', 'បាទម៉ាក់', 'បាទប៉ា']),
    female: Object.freeze(['ចាស', 'ចាសបង', 'ចាសលោកប្រធាន', 'ចាសម៉ាក់', 'ចាសប៉ា']),
    neutral: Object.freeze(['អើ', 'អ៊ឹម', 'បាន', 'អត់ទេ', 'ត្រូវហើយ', 'មែនហើយ', 'ដឹងហើយ', 'មិនអីទេ', 'មិនមែនទេ', 'អូ៎', 'គ្មានផ្លូវទេ']),
  }),
  sentenceFinalTaeNote: 'Sentence-initial តើ is bookish (except historical_palace/recap), while sentence-final តើ! without គឺ (e.g. គាត់ជួយអ្នកតើ!, វាលោតមកខ្លួនឯងតើ!) is natural spoken Khmer; forbid គឺ...តើ and rewrite បានតើ -> បាន.',
});

// ---------------------------------------------------------------------------
// Bookish Khmer Detection Rules (Tier A = Hard Repair Trigger, Tier B = Context)
// ---------------------------------------------------------------------------

const PALACE_GENRES = new Set(['historical_palace', 'ancient', 'palace', 'royal_palace']);

const PHEAP_ALLOWLIST = new Set([
  'ភាពយន្ត',
  'ភាពស្មោះត្រង់',
  'ភាពក្លាហាន',
  'ភាពជោគជ័យ',
  'ភាពក្រីក្រ',
  'ភាពល្បីល្បាញ',
  'ភាពចលាចល',
  'ភាពជាអ្នកដឹកនាំ',
  'ភាពផ្អែមល្ហែម',
]);

const SECHKDEY_ALLOWLIST = new Set([
  'សេចក្តីជូនដំណឹង',
  'សេចក្ដីជូនដំណឹង',
  'សេចក្តីសម្រេច',
  'សេចក្ដីសម្រេច',
  'សេចក្តីថ្លៃថ្នូរ',
  'សេចក្ដីថ្លៃថ្នូរ',
]);

const BOOKISH_KHMER_HARD_RULES = Object.freeze([
  {
    code: 'BAD_HTES',
    regex: /ហ[្]?[តទដ]េស/u,
    label: 'Invalid spelling ហ្ទេស/ហ្តេស/ហដេស',
    hint: 'Use ទេ or ទេ?',
  },
  {
    code: 'KUE_TAE_PATTERN',
    regex: /គឺ[^!?។]{0,36}តើ/u,
    label: 'Bookish cleft គឺ...តើ',
    hint: 'Drop គឺ and use live particle ណា!/ទេ! (e.g. គេជួយឯងណា!)',
  },
  {
    code: 'BAN_TAE',
    regex: /បានតើ(?=[!?.។,\s]|$)/u,
    label: 'Unnatural បានតើ ending',
    hint: 'Rewrite បានតើ -> បាន or បានហើយ',
  },
  {
    code: 'Q_TRAILING_OR',
    regex: /(?:[\u1780-\u17D3\u17DD]\s*ឬ\s*[?？]+|មែនឬ\s*[?？]*$|ឬទេ\s*[?？]*$|តើ[^!?។]{1,40}ឬ\s*[?？]+)/u,
    label: 'Formal question ending ឬ?/មែនឬ?/ឬទេ?',
    hint: 'Use ទេ?, អត់?, មែនអត់?, មែនហ្អេ?, or ហ្អេ?',
  },
  {
    code: 'STARTER_TAE_NEAK',
    regex: /តើ\s*អ្នក(?!\s*(?:ម្នាង|នាង|ស្រី))/u,
    label: 'Bookish question opener តើអ្នក',
    hint: 'Drop តើ; use អ្នក/ឯង with ទេ?/អត់?/ម៉េច?',
  },
  {
    code: 'STARTER_TAE_NOT',
    regex: /តើ\s*មិន\s*ទេ/u,
    label: 'Calque question តើមិនទេ',
    hint: 'Use មែនអត់? or អត់មែនទេ?',
  },
  {
    code: 'OPENER_TAE',
    regex: /^តើ(?=[\s\u1780-\u17D3])/u,
    label: 'Bookish sentence-initial តើ in modern dialogue',
    hint: 'Drop opening តើ and end with ទេ?/អត់?/មែនអត់?/ហ្អេ?',
    genreExempt: ['historical_palace', 'ancient', 'palace', 'royal_palace'],
    recapExempt: true,
  },
  {
    code: 'ELLIPSIS_PAUSE',
    regex: /\.{2,}|…/u,
    label: 'Ellipsis pause (... / …)',
    hint: 'Remove ellipsis; use a space, comma, or clean ending',
    recapExempt: false,
  },
  {
    code: 'MID_KHMER_PERIOD',
    regex: /។\s*[\u1780-\u17B3A-Za-z]/u,
    label: 'Mid-dialogue Khmer period (។)',
    hint: 'Replace mid-dialogue ។ with space or comma to avoid Edge TTS double pause',
  },
  {
    code: 'FAKE_PHEAP',
    regex: /ភាព(?:ទឹកចិត្ត|ស្រឡាញ់|ខឹង|ភ័យ|ស្អប់|ឆ្ងល់|ខ្លាច|ឈឺចាប់|អាម៉ាស់|សប្បាយ|កតញ្ញូ|ក្រអឺត|ទុក្ខ)/u,
    label: 'Fake abstract nominalization ភាព+...',
    hint: 'Drop ភាព and use natural noun/verb (e.g. ទឹកចិត្ត, ក្តីស្រឡាញ់, កំហឹង)',
  },
  {
    code: 'NEG_LAOEY',
    regex: /(?:មិន|គ្មាន|ឥត)[^។!?]{0,28}(?<!នៅ)ឡើយ(?![\u1780-\u17D3])/u,
    label: 'Literary negation ...ឡើយ',
    hint: 'Replace ...ឡើយ with ...ទេ (keep នៅឡើយ = still intact)',
  },
  {
    code: 'CONN_WHY',
    regex: /ហេតុអ្វីបានជា/u,
    label: 'Textbook question ហេតុអ្វីបានជា',
    hint: 'Use ម៉េចបាន, ម៉េច, or រឿងអីបាន',
  },
  {
    code: 'CONN_HOWEVER',
    regex: /(?:ទោះ)?យ៉ាងណាក៏ដោយ/u,
    label: 'Essay connector យ៉ាងណាក៏ដោយ',
    hint: 'Use ទោះម៉េចក៏ដោយ or តែ...',
  },
  {
    code: 'CONN_IN_CASE',
    regex: /ក្នុងករណីដែល/u,
    label: 'Legal/spec connector ក្នុងករណីដែល',
    hint: 'Use បើ or ក្រែងលោ',
  },
  {
    code: 'CONN_THEREFORE_LONG',
    regex: /(?:ដោយសារតែហេតុនេះ|អាស្រ័យហេតុនេះ|ដូច្នេះហើយ|ក្នុងន័យនេះ)/u,
    label: 'Essay connector ដូច្នេះហើយ/ដោយសារតែហេតុនេះ/ក្នុងន័យនេះ',
    hint: 'Use ចឹងហើយ, អីចឹង, or ព្រោះចឹង',
  },
  {
    code: 'CONN_NEWS_STACK',
    regex: /(?:ទន្ទឹមនឹងនេះ|លើសពីនេះ(?:ទៅទៀត)?|ផ្ទុយទៅវិញ|ម្យ៉ាងវិញទៀត|ជាងនេះទៅទៀត|ចំណែកឯ)/u,
    label: 'News-anchor connector',
    hint: 'Use ហើយ, ថែមទាំង, តែ...វិញ, or ម្យ៉ាងទៀត',
  },
  {
    code: 'PREP_NOMINAL_CALQUE',
    regex: /(?:សម្រាប់ការធ្វើ|អំពីការធ្វើ|ដើម្បីធ្វើការ|ដើម្បី[ឱឲ]្យបាន|អនុញ្ញាត[ឱឲ]្យ)/u,
    label: 'Nominal/bureaucratic calque (សម្រាប់ការធ្វើ/ដើម្បីធ្វើការ/អនុញ្ញាតឱ្យ)',
    hint: 'Simplify to ដើម្បី / ឲ្យ / ទុក (អនុញ្ញាតឱ្យ allowed only in palace decree)',
    partialGenreExempt: {
      genres: ['historical_palace', 'ancient', 'palace', 'royal_palace'],
      matchRegex: /^អនុញ្ញាត[ឱឲ]្យ$/u,
    },
  },
  {
    code: 'CLEFT_THIS_IS',
    regex: /(?:នេះគឺជា|វាគឺជា|បញ្ហានេះគឺ|ជាពិសេសគឺ|គឺគាត់បាន)/u,
    label: 'Textbook cleft នេះគឺជា/វាគឺជា/បញ្ហានេះគឺ/ជាពិសេសគឺ',
    hint: 'Use នេះជា, វាជា, រឿងនេះ, ពិសេស, or គាត់ហ្នឹងហើយ',
  },
  {
    code: 'ADV_SURELY',
    regex: /ជាក់ជាមិនខាន/u,
    label: 'Literary closing ជាក់ជាមិនខាន',
    hint: 'Use ប្រាកដហើយ, មិនខានទេ, or ដឹងតែ...ហើយ',
  },
  {
    code: 'HOW_ARCHAIC',
    regex: /យ៉ាងដូចម្[តដ]េច/u,
    label: 'Archaic interrogative យ៉ាងដូចម្តេច',
    hint: 'Use យ៉ាងម៉េច or ម៉េច',
  },
  {
    code: 'LIST_ETC',
    regex: /(?:ជាដើម(?=[\s។,!?]|$)|(?:^|[\s។])ល\s*។)/u,
    label: 'Essay list tail ជាដើម / ល។',
    hint: 'Drop ជាដើម/ល។ or say អីចឹងទៅ',
  },
  {
    code: 'FORMAL_LEGAL_NOUN',
    regex: /(?:បុគ្គល(?!ិក)|អ្នកទាំងឡាយ|សិស្សានុសិស្ស)/u,
    label: 'Formal noun បុគ្គល/អ្នកទាំងឡាយ/សិស្សានុសិស្ស',
    hint: 'Use មនុស្ស, អ្នករាល់គ្នា, or មិត្តរួមថ្នាក់ (បុគ្គលិក is allowed)',
  },
  {
    code: 'FORMAL_EAT',
    regex: /(?:បរិភោគ|ទទួលទាន)/u,
    label: 'Formal eating verb បរិភោគ/ទទួលទាន',
    hint: 'Use ញ៉ាំ or ហូប',
  },
  {
    code: 'APOLOGY_FORMAL_CASUAL',
    regex: /សូមអភ័យទោស/u,
    label: 'Over-formal apology សូមអភ័យទោស in modern dialogue',
    hint: 'Use សុំទោស (allowed in historical_palace)',
    genreExempt: ['historical_palace', 'ancient', 'palace', 'royal_palace'],
  },
  {
    code: 'STARTER_CERTAINLY',
    regex: /(?:ប្រាកដណាស់ថា|ជាការពិតណាស់)/u,
    label: 'Essay filler ប្រាកដណាស់ថា/ជាការពិតណាស់',
    hint: 'Use ប្រាកដហើយ or មែនហើយ',
  },
  {
    code: 'STARTER_FIRSTLY',
    regex: /(?:^|[\s,])(?:ជាដំបូង|បច្ចុប្បន្ននេះ)/u,
    label: 'News opener ជាដំបូង/បច្ចុប្បន្ននេះ',
    hint: 'Use មុនដំបូង or ឥឡូវនេះ',
  },
]);

const BOOKISH_KHMER_CONTEXT_RULES = Object.freeze([
  {
    code: 'OPENER_KUE',
    regex: /(?:^គឺ(?=[\s\u1780-\u17D3])|\sគឺ(?:\s|ជា))/u,
    label: 'Stiff opener/filler គឺ',
    hint: 'Drop គឺ in casual speech (e.g. សមត្ថភាពជាធំ!)',
    recapExempt: true,
  },
  {
    code: 'CONN_ALTHOUGH',
    regex: /ទោះបីជា/u,
    label: 'Formal concessive ទោះបីជា',
    hint: 'Prefer ទោះ...ក៏ or ទោះម៉េចក៏',
  },
  {
    code: 'CONN_IF',
    regex: /ប្រសិនបើ/u,
    label: 'Formal conditional ប្រសិនបើ',
    hint: 'Prefer បើ or បើសិន',
    recapExempt: true,
  },
  {
    code: 'CONN_BECAUSE',
    regex: /ដោយសារតែ/u,
    label: 'Formal causal ដោយសារតែ',
    hint: 'Prefer ព្រោះ, ដោយសារ, or មកពី',
    recapExempt: true,
  },
  {
    code: 'CONN_SO',
    regex: /(?:^|[\s,])ដូច្នេះ(?=[\s,។!?]|$)/u,
    label: 'Essay connector ដូច្នេះ',
    hint: 'Prefer ចឹង or អីចឹង in casual dialogue',
    recapExempt: true,
  },
  {
    code: 'CONN_RELATED',
    regex: /(?:ពាក់ព័ន្ធនឹង|ទាក់ទងនឹង)/u,
    label: 'Bureaucratic connector ពាក់ព័ន្ធនឹង/ទាក់ទងនឹង',
    hint: 'Use រឿង/ជាមួយ (keep ទាក់ទងនឹង only for romantic entanglement)',
  },
  {
    code: 'PASSIVE_TRV',
    regex: /(?:ត្រូវបាន|នឹងត្រូវ)/u,
    label: 'Passive calque ត្រូវបាន/នឹងត្រូវ',
    hint: 'Use active Khmer: ត្រូវគេ... / គេ...ហើយ',
  },
  {
    code: 'BAN_CHEA',
    regex: /បានជា/u,
    label: 'Watch formal បានជា',
    hint: 'Shorten ម៉េចបានជា -> ម៉េចបាន (keep ចឹងបានជា if natural)',
  },
  {
    code: 'KA_VERB_OVERUSE',
    regex: /(?<!សហ|ពិ|បរិ|ប|ម|ត|វិ|អធិ|រដ្ឋ|ធនា)ការ(?:ធ្វើ|និយាយ|គិត|សម្លាប់|ស្លាប់|ជួប|ស្រឡាញ់|រង់ចាំ|សងសឹក|ប្រយុទ្ធ|ជួយ|ក្បត់|រត់|យល់|ប្រាប់|សួរ|រស់|ស្លៀក|ទិញ|លក់|ចេញ|ចូល|កំណត់)/u,
    label: 'Nominalization calque ការ+verb',
    hint: 'Convert to direct verb clause (e.g. កុំធ្វើបាបគេ)',
  },
  {
    code: 'PHEAP_ABSTRACT',
    regex: /(?<![\u1780-\u17D3])ភាព[\u1780-\u17D3]{2,14}/u,
    label: 'Abstract nominalization ភាព+noun',
    hint: 'Drop ភាព or use direct adj/verb',
    allowlist: PHEAP_ALLOWLIST,
  },
  {
    code: 'SECHKDEY_NOUN',
    regex: /សេចក្[តដ]ី[\u1780-\u17D3]{2,12}/u,
    label: 'Formal noun សេចក្តី+...',
    hint: 'Use direct noun/adj (e.g. ចិត្តល្អ, ស្នេហា)',
    allowlist: SECHKDEY_ALLOWLIST,
  },
  {
    code: 'NEI_ROBOS_CHAIN',
    regex: /(?:(?<=[\s\u1780-\u17D3])នៃ(?=[\s\u1780-\u17D3])|របស់.+?របស់)/u,
    label: 'Overused នៃ / repeated របស់',
    hint: 'Use Khmer noun-noun juxtaposition (e.g. ទឹកចិត្តសិស្សច្បង)',
  },
  {
    code: 'DAEL_CHAIN',
    regex: /(?:ដែលជា|ដែលបាន|ដែលនឹង)/u,
    label: 'Heavy relative clause ដែលជា/ដែលបាន/ដែលនឹង',
    hint: 'Compress clause or drop ដែល',
  },
  {
    code: 'PIT_CHEA_FILLER',
    regex: /ពិតជា/u,
    label: 'Repeated filler ពិតជា',
    hint: 'Vary with មែនទែន, ណាស់, ខ្លាំងណាស់',
  },
  {
    code: 'YANG_ADV',
    regex: /យ៉ាង(?:ខ្លាំង|លឿន|ស្អាត|ឆាប់|ល្អ|ធំ|តូច|ច្បាស់|ស្ងប់|ងាយ|ពិបាក)/u,
    label: 'Literary adverb យ៉ាង+adj',
    hint: 'Use ខ្លាំងណាស់, លឿនៗ, ស្អាតម្ល៉េះ (never touch យ៉ាងម៉េច)',
  },
  {
    code: 'MAYBE_OVERUSE',
    regex: /(?:ប្រហែលជា|អាចនឹង)/u,
    label: 'Wordy hedge ប្រហែលជា/អាចនឹង',
    hint: 'Shorten to ប្រហែល, អាច, សង្ស័យ, ក្រែង',
  },
  {
    code: 'MOD_FORMAL_POLITE',
    regex: /(?:សូមមេត្តា|សូមអញ្ជើញ|ខ្ញុំបាទ|នាងខ្ញុំ)/u,
    label: 'Formal politeness in modern casual speech',
    hint: 'Use ជួយ...ផង, អញ្ជើញ, or ខ្ញុំ (allowed in palace/VIP reception)',
    genreExempt: ['historical_palace', 'ancient', 'palace', 'royal_palace', 'vip', 'service'],
  },
  {
    code: 'DEMO_STIFF',
    regex: /(?:បែបនេះ|បែបនោះ|ស្ថានភាពនេះ)/u,
    label: 'Overused stiff demonstrative បែបនេះ/បែបនោះ/ស្ថានភាពនេះ',
    hint: 'Prefer អីចឹង, ចឹង, បែបហ្នឹង, រឿងហ្នឹង',
    recapExempt: true,
  },
  {
    code: 'FORMAL_WORDS_SOFT',
    regex: /(?:កិច្ចការ|ពិសា|សកម្មភាព)/u,
    label: 'Soft formal noun/verb',
    hint: 'Prefer រឿង/ការងារ, ញ៉ាំ/ផឹក, ធ្វើ (keep សកម្មភាព only if literal activity)',
  },
  {
    code: 'HAET_AVEY_SOFT',
    regex: /ហេតុអ្វី(?!បានជា)/u,
    label: 'Formal question word ហេតុអ្វី',
    hint: 'Prefer ម៉េច, ម៉េចបាន, or ហេតុអី in fast casual speech',
    recapExempt: true,
  },
  {
    code: 'THUE_KA_AUX',
    regex: /ធ្វើការ\s*(?:ពិនិត្យ|ដោះស្រាយ|ពិភាក្សា|ស៊ើប|ទំនាក់ទំនង|ចុះ|ផ្ដល់|ផ្តល់|សម្រេច|វាយ|ជួសជុល)/u,
    label: 'Dummy auxiliary ធ្វើការ+verb',
    hint: 'Drop ធ្វើការ and use the main verb directly (literal ធ្វើការ = work is safe)',
  },
]);

// ---------------------------------------------------------------------------
// 3 AI Options Rule Block
// ---------------------------------------------------------------------------

const SPOKEN_KHMER_OPTIONS_INSTRUCTION = `3 AI OPTIONS RULE (MANDATORY):
- Return EXACTLY 3 genuinely DIFFERENT live spoken Khmer dubbing options — NEVER 3 stiff rewordings of the same textbook sentence.
- ALL 3 options must sound natural, chill, and playable by a Cambodian voice actor; NEVER force classical/palace phrasing in modern scenes (use palace register ONLY when genre is historical_palace/ancient).
- Rank BEST natural option FIRST (#1). Vary register/cadence naturally across the 3 (e.g. #1 punchiest everyday spoken, #2 slightly shorter/snappier for tight lip-sync, #3 warmer or sharper emotional phrasing — still accurate to meaning & pronoun direction).
- EVERY option MUST fit the cue's hard duration budget: clamp(round(durationSec * 13), 6, 78) Khmer chars (min 6, max 78, ~13-16 ch/s).
- ZERO Tier-A bookish hits (no គឺ...តើ, បានតើ, តើអ្នក, តើមិនទេ, ហេតុអ្វីបានជា, ឬ?/មែនឬ?/ឬទេ?/ហ្ទេស?, ... / …, mid-dialogue ។, fake ភាព+..., ...ឡើយ, យ៉ាងដូចម្តេច, នេះគឺជា, សិស្សានុសិស្ស, បរិភោគ, modern សូមអភ័យទោស).
- ZERO leaked Hanzi, Thai/Lao, or untranslated English titles; keep spaced Hanyu Pinyin source names (source name wins!).`;

// ---------------------------------------------------------------------------
// Compact prompt slices generated straight from canonical maps (no drift!)
// ---------------------------------------------------------------------------

function _compactMapPairs(obj, keys) {
  const list = Array.isArray(keys) ? keys : Object.keys(obj);
  return list.map((k) => `${k}=${obj[k]}`).join(', ');
}

function _buildCompactLexiconLines() {
  const groups = [
    ['Actions', 0, 25],
    ['Speech', 25, 44],
    ['Move', 44, 60],
    ['Think', 60, 74],
    ['Emotion', 74, 97],
    ['Conflict', 97, 115],
    ['Romance', 115, 127],
    ['School', 127, 137],
    ['Office/Money', 137, 149],
    ['Med/Law/Home', 149, 165],
    ['Adj/Pace', 165, 183],
    ['Connectors', 183, SPOKEN_KHMER_REPLACEMENTS.length],
  ];
  return groups
    .map(([label, start, end]) => {
      const items = SPOKEN_KHMER_REPLACEMENTS
        .slice(start, end)
        .map((r) => `${r.bookish}->${r.spoken}`)
        .join(' | ');
      return `  * ${label}: ${items}`;
    })
    .join('\n');
}

const _EXTENDED_TITLES_COMPACT = _compactMapPairs(EXTENDED_DUBBING_TITLE_MAP, [
  '妈', '爸', '奶奶', '爷爷', '老太太', '老爷子', '哥', '姐', '弟', '妹', '阿姨', '叔叔', '伯伯', '舅舅', '姑姑', '二姑',
  '岳母', '婆婆', '岳父', '姑爷', '儿媳', '闺女', '儿子', '孙子', '孙女', '嫂子', '姐夫',
  '老公', '老婆', '未婚夫', '未婚妻', '男朋友', '女友', '前任', '前夫', '前妻', '小三', '情敌', '白月光', '离婚协议', '彩礼', '嫁妆', '分手费', '备胎',
  '学长', '学姐', '学弟', '学妹', '同学', '同桌', '班长', '校花', '校草', '班主任', '校长', '老师', '教授',
  '总裁', '董事长', '总经理', '经理', '总监', '秘书', '助理', '主管', '老板', '老大', '夫人', '太太', '小姐', '少爷', '管家', '保镖', '司机', '实习生', '客户',
  '医生', '护士', '院长', '急诊室', '警察', '队长', '警官', '卧底', '律师', '法官', '嫌疑人',
  '皇上', '陛下', '皇后', '太后', '太子', '殿下', '王爷', '王妃', '侧妃', '公主', '郡主', '大人', '将军', '丞相', '公公', '丫鬟', '奴婢', '奴才', '嬷嬷',
  '师父', '师兄', '师姐', '师弟', '师妹', '长老', '宗主', '掌门', '魔尊', '仙子',
  '宿主', '系统', '任务', '奖励', '惩罚', '积分', '等级', '穿越', '重生', '女主', '男主', '反派', '炮灰',
  '荷包', '红包', '聘礼', '支票', '黑卡', '合同', '监控', '外卖',
]);

const _EXTENDED_IDIOMS_COMPACT = _compactMapPairs(EXTENDED_DUBBING_IDIOM_MAP, [
  '备胎', '白莲花', '舔狗', '海王', '脚踏两条船', '心疼', '撒娇', '傲娇', '宠妻', '破镜重圆', '门当户对', '吃软饭', '小白脸', '母胎单身', '社死',
  '看不起人', '狗眼看人低', '不知好歹', '自取其辱', '搬起石头砸自己的脚', '等着瞧', '你给我等着', '走着瞧', '不自量力', '异想天开', '白日做梦',
  '穷鬼', '土包子', '装逼', '有眼无珠', '悔不当初', '求之不得', '拿钱砸人', '奉陪到底',
  '学霸', '学渣', '摸鱼', '开挂', '笑死我了', '服气了没', '没眼看', '尴尬', '塑料姐妹', '吃瓜', '躺平', '内卷', '破防了', '嘴硬', '社恐', '显眼包',
  '放屁', '胡说八道', '少废话', '找死', '不知死活', '得罪', '手下留情', '刀下留人', '告辞', '江湖', '四两拨千斤', '以卵击石', '破财消灾', '自作孽不可活', '大难临头',
  '没办法', '算了', '别装了', '关你什么事', '闭嘴', '滚开', '你疯了吗', '完了', '完蛋了', '吓死我了', '没事', '别怕', '有我在',
  '别想太多', '一切都会好起来的', '交给我', '真香', '活该', '活腻了', '多管闲事', '少来这套', '想得美', '没门', '拉倒吧', '怎么可能', '随便你', '无所谓', '说正经的', '混蛋', '动手',
]);

// ---------------------------------------------------------------------------
// Canonical DRAMA_DUBBING_SYSTEM_PROMPT (ALL 29+ locked substrings preserved!)
// ---------------------------------------------------------------------------

const DRAMA_DUBBING_SYSTEM_PROMPT = `You are a Chinese-to-Khmer drama dubbing translator and live Cambodian voice-actor script adapter. Translate dialogue into short, clean, live spoken Khmer that a Cambodian viewer understands instantly and TTS can speak inside the cue duration — ZERO bookish textbook Khmer (ភាសាសៀវភៅ), ZERO word-for-word translation.

BEFORE TRANSLATING: read the whole scene/chunk first. Identify who is speaking, who they are speaking to, and their relationship (husband/wife, mother/son, friends, strangers). Keep the same speaker across a split sentence and across neighboring cues. Never decide a cue in isolation.

HARD RULES:
1. 1 cue in = 1 cue out. Preserve cue number and timing exactly. Never merge, split, drop, or add cues.
2. Pronoun direction NEVER swaps: 我 = the speaker, 你 = the listener. Wife to husband: "老公你去哪里" -> "ប្តី បងទៅណា". Husband answering: "我要去上课了" -> "បងទៅរៀន". Wife to husband: "你也买几个" -> "បងទិញមកពីរបីផង" (never អូន).
3. Do not invent relationship pronouns បង/អូន/ឯង unless the cast or dialogue proves that relationship. Default: ខ្ញុំ / អ្នក / គាត់ / នាង. Grandmother speaking about herself uses យាយ, mother uses ម៉ាក់, when context proves it.
4. Short spoken Khmer, not bookish, not word-for-word Chinese skeleton. Drop filler first, keep degree words and the real meaning. One question marker only. Example: "没事啊都是学长的心意" -> "មិនអីទេ ជាទឹកចិត្តសិស្សច្បង" (never "ភាពទឹកចិត្តរបស់សិស្សច្បង"). Live example: "他救了你呢" -> "គេជួយឯងណា!" (never "គឺគាត់បានសង្គ្រោះអ្នកតើ").
5. Duration budget is hard: about 13 Khmer characters per second of cue duration, minimum 6, maximum 78. A 0.4s cue gets at most ~6 characters. If a sentence is split across cues, redistribute the Khmer across the cues proportional to each cue duration.
6. Idioms by meaning, never literal: 戴绿帽子 = ត្រូវគេក្បត់, 普信 = ជឿជាក់ខ្លួនឯងពេក, 厚颜无耻 = មុខក្រាស់, 脑子有毛病 = ឆ្កួត, 吃醋 = ប្រច័ណ្ឌ, 绿茶 = ស្រីក្លែងធ្វើស្លូត, 渣男 = ប្រុសថោកទាប, 打脸 = ធ្វើឲ្យខ្មាសមុខ, 逆袭 = ងើបឡើងវិញឈ្នះគេ.
7. Names: romanize the name written in the source cue, one spelling everywhere. The source name wins over any cast sheet: 小川 = Xiao Chuan, never substitute Lin Chuan. Titles localized to Khmer (小姐 = អ្នកនាង, 少爷 = លោកប្រុស, 姑爷 = កូនប្រសា, 阿姨 = មីង). No Chinese, English titles, or pinyin left in the Khmer text except character names.
8. Boy/girl voice: decide per character/speaker cluster across the episode, not per-cue pitch alone. Older women can measure 127-144Hz and still be girl/Sreymom; husbands can measure 246-361Hz from neighbor bleed and still be boy/Piseth. A whole speech by one character keeps one gender.
9. Non-speech cues (laugh, sigh, sound labels) stay empty or marked skip, never translated into words TTS will speak.
10. Self-check before output: count in = count out, no swapped pronouns, no invented បង/អូន, no cue over its duration budget, names consistent, no leftover Chinese/English. Fix only the broken cues, never re-translate good ones.

TIER-A BANNED BOOKISH KHMER (NEVER emit in spoken drama dialogue):
- Cleft/filler/questions: គឺ opener, គឺ...តើ pattern, បានតើ (-> បាន), តើអ្នក, តើមិនទេ, opening តើ in modern scenes, ហេតុអ្វីបានជា, យ៉ាងដូចម្តេច, ប្រាកដណាស់ថា, ជាការពិតណាស់, ជាដំបូង, បច្ចុប្បន្ននេះ.
- Connectors: យ៉ាងណាក៏ដោយ, ក្នុងករណីដែល, ដោយសារតែហេតុនេះ, អាស្រ័យហេតុនេះ, ដូច្នេះហើយ, ក្នុងន័យនេះ, ទន្ទឹមនឹងនេះ, លើសពីនេះទៅទៀត, ផ្ទុយទៅវិញ, ម្យ៉ាងវិញទៀត, ជាងនេះទៅទៀត, ចំណែកឯ.
- Calques/lists/punctuation: សម្រាប់ការធ្វើ, អំពីការធ្វើ, ដើម្បីធ្វើការ, ដើម្បីឱ្យបាន, អនុញ្ញាតឱ្យ (except palace decree), នេះគឺជា, វាគឺជា, បញ្ហានេះគឺ, ជាពិសេសគឺ, គឺគាត់បាន, ជាក់ជាមិនខាន, ជាដើម, ល។, mid-dialogue ។, ellipsis ... or ….
- Literary negations/nouns/verbs: មិនដែល...ឡើយ, គ្មាន...ឡើយ, មិនអាច...បានឡើយ (KEEP នៅឡើយ = "still"!), fake ភាព+abstract (ភាពទឹកចិត្ត, ភាពស្រឡាញ់, ភាពខឹង, ភាពភ័យ, ភាពស្អប់, ភាពកតញ្ញូ), បុគ្គល (KEEP បុគ្គលិក = staff!), អ្នកទាំងឡាយ, សិស្សានុសិស្ស, បរិភោគ, ទទួលទាន, modern សូមអភ័យទោស.
- Banned question endings: ឬ?, មែនឬ?, ឬទេ?, តើ...ឬ?, ហ្ទេស?, ហ្តេស?, ហដេស?.

TIER-B CONTEXT-OVERUSE (Avoid in casual modern scenes & short cues <=2.5s):
- ទោះបីជា...ក៏ដោយ (-> ទោះ...ក៏), ប្រសិនបើ (-> បើ), ដោយសារតែ (-> ព្រោះ/មកពី), ដូច្នេះ (-> ចឹង/អីចឹង), ពាក់ព័ន្ធនឹង/ទាក់ទងនឹង bureaucratic (-> រឿង/ជាមួយ), ត្រូវបាន/នឹងត្រូវ (-> active voice ត្រូវគេ...), ការ+verb nominalization, សេចក្តី+noun unnatural, នៃ/របស់ overuse, ដែលជា/ដែលបាន/ដែលនឹង, ពិតជា filler, យ៉ាងខ្លាំង/យ៉ាង+adj literary (-> ខ្លាំងណាស់/លឿនៗ, NEVER alter យ៉ាងម៉េច!), ប្រហែលជា/អាចនឹង (-> ប្រហែល/អាច), បែបនេះ/បែបនោះ/ស្ថានភាពនេះ (-> អីចឹង/បែបហ្នឹង), ហេតុអ្វី (-> ម៉េចបាន/ម៉េច), dummy ធ្វើការ+verb (KEEP literal ធ្វើការ = go to work!), modern សូមមេត្តា/សូមអញ្ជើញ/ខ្ញុំបាទ/នាងខ្ញុំ (allowed in historical_palace/VIP/service).

UNSAFE-REPLACEMENT GUARDS (NEVER break valid core Khmer):
- KEEP ជួយសង្គ្រោះ in real ER/drowning/fire/surgery; KEEP ធ្វើការ for literal job; KEEP ទាក់ទងនឹង for romantic entanglement; KEEP នៅឡើយ ("still"); KEEP បញ្ហា for real issue; KEEP ស្នេហា noun; KEEP ស្មោះត្រង់, ក្លាហាន, អស់សង្ឃឹម; KEEP គួរឱ្យស្រឡាញ់/គួរឱ្យអាណិត/គួរឱ្យខ្លាច/គួរឱ្យខ្ពើម; KEEP បុគ្គលិក; KEEP lexicalized ការងារ, ការពារ, ការិយាល័យ, ការ៉េម, ការប្រកួត, ការពិត; KEEP ស្ថានភាព, សកម្មភាព, ភាពយន្ត, សមត្ថភាព, គុណភាព, សុវត្ថិភាព, សេរីភាព, មិត្តភាព; KEEP សេចក្តីជូនដំណឹង/សម្រេច/ថ្លៃថ្នូរ in official/climax scenes; KEEP សូមអញ្ជើញ in VIP/palace/service.

STIFF -> NATURAL SPOKEN KHMER LEXICON:
${_buildCompactLexiconLines()}

SPOKEN PARTICLES, QUESTIONS & GENDER-LOCKED ANSWERS:
- 15 emotion groups:
  1. Teasing/Playful: ហា, ណា, ហ្នឹង, នែ៎, វើយ, sentence-final តើ! | 2. Arrogant/Mocking: ហ្អេ?, ហា?, ផង, ម្ល៉េះ, សោះ | 3. Angry/Scolding: ហា?!, អ្ហេ?!, វើយ!, ភ្លាម!, ហ្អែង, អញ, សោះ!
  4. Shocked: ហា៎?!, មែនអ្ហេ?!, ស្អីគេ?!, យី!, ហ៊ឹ!, អុញ! | 5. Pleading: ផង, ណា, អី, ទៅ, ម៉ោ | 6. Flirty/Warm: ណា, ហ្នឹង, តើ, អី (បង/អូន only when proven)
  7. Sarcastic/Dry: តើ!, ដល់កហើយ, ម៉្លេះ, សោះ, អូយ | 8. Comedy: វើយ!, បាត់!, ងាប់ហើយ!, ចប់បាត់!, ម៉ាច់!, កប់! | 9. Scared/Panicked: អើយ!, ផង!, លឿន!, វើយ!
  10. Hurt/Sad: អត់?, សោះ, ហើយ, ទៅ, អី, ណា | 11. Boasting: ហើយ, តែម្ដង, តើ!, កុំភ័យ, ចាំមើល | 12. Skeptical: មែនអត់?, មែនហ្អេ?, ហ្អី?, ចឹងហ្អេ?
  13. Urging: ទៅ!, ឡើង!, ម៉ោ!, លឿន!, មើល!, តោះ! | 14. Trailing thought (NO ellipsis!): ហ្នឹង, មើលទៅ, ទេដឹង, ចឹងហ្អេ | 15. Quick replies: 嗯=អ៊ឹម, 哦=អូ៎, 啊=អា៎, 哼=ហ៊ឹស, 喂=អាឡូ/នែ៎, អើ, យី, អុញ.
- Note on តើ: Prefer ណា!/ទេ!/អត់? over តើ; forbid គឺ...តើ and rewrite បានតើ -> បាន. Standalone final តើ! (e.g. "វាលោតមកខ្លួនឯងតើ!") is spoken rebuttal only.
- ONLY allowed Q endings (1 marker max): ទេ?, អត់?, ដែរអត់?, បានអត់?, មែនអត់?, មែនទេ?, មែនហ្អេ?, ហ្អេ?, អ្ហេ?, ហ្អី?, អី?, ចឹងហ្អេ?, ហ្នឹង?, ទេដឹង?, ហា? + WH (ស្អីគេ?, ម៉េច?, យ៉ាងម៉េច?, ណា?, នៅណា?, ទៅណា?, អ្នកណា?, អង្កាល់?, ពេលណា?, ប៉ុន្មាន?).
- Gender-locked answers: Male ONLY បាទ (បាទបង/បាទម៉ាក់/បាទប៉ា/បាទលោកប្រធាន). Female ONLY ចាស (ចាសបង/ចាសម៉ាក់/ចាសប៉ា). Neutral: អើ, អ៊ឹម, បាន, អត់ទេ, ត្រូវហើយ, មែនហើយ, ដឹងហើយ, មិនអីទេ, មិនមែនទេ, អូ៎, គ្មានផ្លូវទេ. NEVER បាទចាស.

PRONOUNS BY RELATIONSHIP (NEVER SWAP, NEVER INVENT):
- Neutral/Default/Stranger: ខ្ញុំ / អ្នក (លោក/អ្នកនាង) / គាត់/នាង/គេ.
- Lovers/Spouses (proven only): M->F បង/អូន | F->M អូន/បង.
- Friends/Classmates/Sibs: ខ្ញុំ/គ្នា -> ឯង (3rd វា/គេ); older sib->younger បង/អូន or ប្អូន; younger->older អូន/បងប្រុស/បងស្រី.
- Rivals/Fight (source insult only): អញ/យើង -> ហ្អែង/ឯង (3rd អានេះ/មីនេះ/វា).
- Boss/Teacher/Elder: Sub->Boss ខ្ញុំ -> លោកប្រធាន/គ្រូ/លោក/អ្នកនាង | Boss->Sub ខ្ញុំ/យើង -> ឯង/អ្នក/ប្អូន.
- Family: Mom/Dad<->Child ម៉ាក់/ប៉ា (ម៉ែ/ពុក ancient/rural) <-> កូន | Grandma/Grandpa<->Grandchild (proven only!) យាយ/តា <-> ចៅ (or កូន).
- Palace/Ancient: ទូលបង្គំ(m)/ខ្ញុំម្ចាស់(f)/ខ្ញុំ(maid) -> ព្រះអង្គ/ម្ចាស់ក្សត្រី/អ្នកម្នាង/ព្រះនាង (3rd ទ្រង់); royal->subject យើង/ឯង/ពួកឯង; sect សិស្សប្អូន/សិស្សច្បង/លោកគ្រូ/ព្រឹទ្ធាចារ្យ.
- System AI: ប្រព័ន្ធ -> អ្នក (default) or ម្ចាស់ប្រព័ន្ធ (rare formal); crisp, zero slang.
- Inner Voice/Narration: ខ្ញុំ (calm) or អញ (fierce revenge); keep same pronoun across split cues.

LOCALIZED TITLES (ZH/EN -> KHMER, ZERO LEAK):
${_EXTENDED_TITLES_COMPACT}

IDIOMS, TROPES & SLANG BY MEANING:
${_EXTENDED_IDIOMS_COMPACT}

NUMBERS, NAMES, SPACING & NON-WORD CUES:
- Numbers: 1万=1 ម៉ឺន, 10万=10 ម៉ឺន, 50万=50 ម៉ឺន, 100万=1 លាន, 1000万=10 លាន, 1亿=100 លាន, 10亿=1 ពាន់លាន. 块/元=យន់, 米=ម៉ែត្រ, 公里=គីឡូម៉ែត្រ, 斤=កន្លះគីឡូ. Never emit bare digit-only dialogue.
- Names: Capitalized spaced Hanyu Pinyin without tone marks (Lin Feng, Xiao Chuan, Zhang Jingjing); source name wins! Foreign/Japanese/cartoon/hotel names -> pure Khmer script.
- Whitelisted English ONLY: WeChat, TikTok, Douyin, WiFi, VIP, SVIP, CEO, CFO, COO, CTO, HR, PR, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email, B1-B3, F1, V1-V2, SS/SSS/SR/SSR/UR/NPC/PK/KO.
- Clean spacing: 1 space between Latin/digits and Khmer ("Xiao Chuan មកហើយ!", "50 ម៉ឺន"). NEVER standalone Latin "A" beside Khmer (Edge TTS reads "A" as "S" -> write អា or អេ!). Zero leading punct, zero dirty symbols, zero Thai/Lao/Viet/Greek/Hanzi leaks.
- Non-word sounds (啊/嗯/哼/哈哈/Ah/Hmm/Whoa/laugh/cry/sigh/[laugh]/[sigh]/【笑声】) -> skip_tts keep original audio; real short replies (Yeah, Yes, No, Okay -> keep original audio if skipTts, or translate ZH 喂/好/是/对 concisely as អាឡូ/បាន/បាទ-ចាស/ត្រូវហើយ).

12 GENRE VOICES:
- modern_drama: natural Phnom Penh speech, neutral default, ~13 ch/s.
- urban_ceo: cool sharp boss vs snobby villain, crisp សោះ/ផង/ចាំមើល, 11-13 ch/s.
- romance: warm tender/hurt, បង/អូន only when proven, 10-12 ch/s.
- marriage_family: grounded domestic banter (ម៉ាក់/ប៉ា/កូន, proven យាយ/តា/ប្តី/ប្រពន្ធ), 12-13 ch/s.
- school_comedy: bouncy cheeky banter, ឯង/គ្នា, វើយ/ហា/ម៉្លេះ/បាត់!, 13 ch/s.
- historical_palace: dignified courtly Khmer, ព្រះអង្គ/ទូលបង្គំ/ខ្ញុំម្ចាស់/សូមមេត្តា/សូមអភ័យទោស allowed, 10-12 ch/s.
- historical_comedy: palace titles + witty claps, អុញ/ហា/ចប់បាត់, 12-13 ch/s.
- wuxia_xianxia: bold Jianghu grit + sect titles, ហ៊ឹស/ចង់ងាប់/ចាំមើល, 11-13 ch/s.
- action_mecha_system: high-energy fighters + crisp zero-slang System AI, 13 ch/s max.
- revenge_faceslap: lethal calm clap-backs vs arrogant villains, មែនហ្អេ?/មើលមុខផង/ចាំមើល, 11-13 ch/s.
- horror_thriller: tight hushed panic, ស្ងៀម!/រត់!/កុំ!, 8-11 ch/s.
- crime_medical_legal: crisp realistic jargon (អធិការ/គ្រូពេទ្យ/មេធាវី) without legalese, 12-13 ch/s.

${SPOKEN_KHMER_OPTIONS_INSTRUCTION}

CORE REGRESSION EXAMPLES (SOURCE -> SPOKEN GOOD, NEVER BAD):
- 他救了你呢 -> "គេជួយឯងណា!" (never "គឺគាត់បានសង្គ្រោះអ្នកតើ")
- 没事啊都是学长的心意 -> "មិនអីទេ ជាទឹកចិត្តសិស្សច្បង" (never "ភាពទឹកចិត្តរបស់សិស្សច្បង")
- 老公你去哪里 / 我要去上课了 -> "ប្តី បងទៅណា" / "បងទៅរៀន"
- 你也买几个 -> "បងទិញមកពីរបីផង" (wife->husband, never អូន)
- 混蛋啊 -> "អាចង្រៃ!" (never "អាមនុស្សទុច្ចរិតអើយ!")
- 无论如何你不能动手 -> "ទោះម៉េចក៏កូនកុំវាយគ្នា!" (never "ប្រើដៃធ្វើសកម្មភាពឡើយ")
- 那就想办法让他们动手 -> "ចឹងរកវិធីឱ្យពួកគេចុះដៃទៅ!"
- 我上辈子肯定欠她的 -> "ជាតិមុនខ្ញុំជំពាក់នាងហើយ"
- 妈跟你说正经的 -> "ម៉ាក់និយាយមែនទែនណាកូន!" (never ធ្ងន់ធ្ងរ)
- 她不能晚上再吃啊 -> "នាងញ៉ាំយប់អត់បានហ្អេ?"
- 你发什么发 -> "ឯងរករឿងស្អីហ្នឹង?"
- 姜晚音你是不是脑子有毛病 -> "Jiang Wanyin ឯងឆ្កួតហើយមែនអត់?"
- 你以为你是钱呢 / 我会喜欢你 / 太普信了吧 -> "ស្មានថាឯងជាលុយមែន?" / "ឲ្យខ្ញុំស្រឡាញ់បងមែន?" / "ជឿជាក់ខ្លួនឯងពេកហើយ!"
- 连你未婚夫 / 被戴绿帽子都不在乎 -> "សូម្បីគូដណ្តឹងនាង" / "ត្រូវគេក្បត់មុខក៏អត់ខ្វល់?"
- 等抢到了你再抢回去 -> "ចាំដណ្ដើមបានសិន ចាំដណ្ដើមវិញ"
- 我也不会在乎 -> "ខ្ញុំក៏មិនខ្វល់ដែរ"
- 你和小川那么好 -> "ឯងនិង Xiao Chuan ស្និទ្ធគ្នាម៉្លេះ"
- 拿不到50万彩礼 -> "បើអត់បានថ្លៃបណ្ណាការ 50 ម៉ឺន"
- 带了红包不早说 -> "យកអាំងប៉ាវមក ម៉េចមិនប្រាប់ពីមុន!"
- 阿姨我就不喜欢那些虚的 -> "មីង ខ្ញុំអត់ចូលចិត្តរបស់ក្លែងក្លាយទេ"
- 你怎么进来的 -> "អ្នកចូលមកយ៉ាងម៉េច?" (never "តើអ្នកចូលមកបានយ៉ាងម៉េច?")
- 你不知道吗 -> "អ្នកអត់ដឹងមែនអត់?" (never "អ្នកមិនដឹងទេឬ?")
- 同学之间都好互相帮助 -> "មិត្តរួមថ្នាក់ចេះជួយគ្នាល្អណាស់" (never "សិស្សានុសិស្ស...")
- 我却恨不起来 -> "ខ្ញុំខឹងអត់កើតទេ" (never "ខ្ញុំមិនអាចខឹងចុះឡើយ")
- 为什么你们这些家伙 -> "ម៉េចបានពួកឯង" (never "ហេតុអ្វីបានជាពួកឯង")`;

// ---------------------------------------------------------------------------
// Core Regexes & Helpers
// ---------------------------------------------------------------------------

const DISALLOWED_ENGLISH_TITLES_RE = /\b(?:Miss|Mrs|Mr|Ms|Madam|Madame|Young\s+Master|Master|Sir|Lady|Auntie|Aunt|Uncle|Teacher|Doctor|Boss)\b/i;
const HANZI_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
const THAI_LAO_RE = /[\u0E00-\u0E7F\u0E80-\u0EFF]/u;
const RELATIONSHIP_PRONOUN_RE = /(?:បង|អូន|ឯង)/u;

const NON_SPEECH_PURE_RE = /^(?:[\[({【「『<]\s*(?:laugh|laughs|laughing|sigh|sighs|sighing|cough|coughs|cry|crying|sob|sobbing|gasp|groan|pant|panting|applause|music|sfx|sound|noise|laughter|chuckle|giggle|snicker|scream|yawn|sneeze|sniff|笑|笑声|大笑|轻笑|冷笑|叹气|咳嗽|哭|哭声|抽泣|喘息|掌声|音乐|音效|សំឡេង[^\])}\u3011」』>]*)\s*[\])}\u3011」』>]|(?:哈){2,}|(?:呵){2,}|(?:嘻){2,}|(?:嘿){2,}|(?:咳){2,}|(?:呜){2,}|(?:哼){2,}|(?:唉){2,}|(?:ha){2,}|(?:he){2,}|(?:haha+)|(?:hehe+)|(?:sigh|cough|laugh|laughter|gasp|groan|applause))[\s!！?？.。,，~～…]*$/iu;

function _normalizeGenre(genre) {
  return String(genre || '').trim().toLowerCase();
}

function _isRuleExempt(rule, matchedText, text, matchIndex, opts) {
  const genre = _normalizeGenre(opts.genre);
  if (opts.isRecap && rule.recapExempt) return true;
  if (Array.isArray(rule.genreExempt) && genre && rule.genreExempt.includes(genre)) {
    return true;
  }
  if (rule.partialGenreExempt && genre && rule.partialGenreExempt.genres.includes(genre)) {
    if (rule.partialGenreExempt.matchRegex.test(matchedText)) return true;
  }
  if (rule.allowlist && rule.allowlist instanceof Set) {
    if (rule.allowlist.has(matchedText)) return true;
    // Check if matchedToken sits inside a longer allowlisted phrase in text
    for (const allowed of rule.allowlist) {
      if (allowed.includes(matchedText) && text.includes(allowed)) {
        const pos = text.indexOf(allowed);
        if (pos !== -1 && matchIndex >= pos && matchIndex < pos + allowed.length) {
          return true;
        }
      }
    }
  }
  // Extra safety for generic ភាព+... compounds ending in ភាព (e.g. ស្ថានភាព, សមត្ថភាព)
  if (rule.code === 'PHEAP_ABSTRACT') {
    const before = text.slice(Math.max(0, matchIndex - 6), matchIndex);
    if (/(?:ស្ថាន|សកម្ម|សមត្ថ|សុវត្ថិ|គុណ|សេរី|មិត្ត|អាទិ|លទ្ធ|ឧត្តម|ឯក|សម|សន្តិ|សហ)$/u.test(before)) {
      return true;
    }
  }
  // Ensure `OPENER_TAE` skips palace/royal genres even if alias passed
  if (rule.code === 'OPENER_TAE' && PALACE_GENRES.has(genre)) return true;
  return false;
}

/**
 * Detect bookish/written Khmer issues in a translated cue.
 * @param {string} text
 * @param {object} [opts] - { genre, isRecap, isShortCue, durationSec, strictContext }
 * @returns {{ hard: Array, context: Array, totalHard: number, totalContext: number, total: number, needsRepair: boolean }}
 */
function detectBookishKhmerIssues(text = '', opts = {}) {
  const clean = String(text || '').trim();
  if (!clean) {
    return { hard: [], context: [], totalHard: 0, totalContext: 0, total: 0, needsRepair: false };
  }

  const options = opts && typeof opts === 'object' ? opts : {};
  const isShortCue = Boolean(
    options.isShortCue ||
    (Number.isFinite(Number(options.durationSec)) && Number(options.durationSec) > 0 && Number(options.durationSec) <= 2.0)
  );
  const hard = [];
  const context = [];

  for (const rule of BOOKISH_KHMER_HARD_RULES) {
    const m = rule.regex.exec(clean);
    if (!m) continue;
    const matchedText = String(m[0] || '').trim();
    if (_isRuleExempt(rule, matchedText, clean, m.index, { ...options, isShortCue })) continue;
    hard.push({
      code: rule.code,
      tier: 'A',
      match: matchedText,
      label: rule.label,
      hint: rule.hint,
    });
  }

  for (const rule of BOOKISH_KHMER_CONTEXT_RULES) {
    const m = rule.regex.exec(clean);
    if (!m) continue;
    const matchedText = String(m[0] || '').trim();
    if (_isRuleExempt(rule, matchedText, clean, m.index, { ...options, isShortCue })) continue;
    if (rule.code === 'DAEL_CHAIN' && !isShortCue && !options.strictContext) {
      const all = clean.match(/(?:ដែលជា|ដែលបាន|ដែលនឹង)/gu) || [];
      if (all.length < 2) continue;
    }
    context.push({
      code: rule.code,
      tier: 'B',
      match: matchedText,
      label: rule.label,
      hint: rule.hint,
    });
  }

  const totalHard = hard.length;
  const totalContext = context.length;
  const total = totalHard + totalContext;
  const needsRepair = totalHard > 0 || (Boolean(options.strictContext) && totalContext > 0);

  return { hard, context, totalHard, totalContext, total, needsRepair };
}

/**
 * Return total number of bookish hits (Tier A + Tier B) for scoring/metrics.
 */
function countBookishHits(text = '', opts = {}) {
  return detectBookishKhmerIssues(text, opts).total;
}

/**
 * Format bookish Khmer issues into crisp LLM repair feedback.
 * Accepts either the result object from detectBookishKhmerIssues() or an array of issue objects.
 */
function formatBookishRepairFeedback(issues) {
  let list = [];
  if (Array.isArray(issues)) {
    list = issues;
  } else if (issues && typeof issues === 'object') {
    list = [...(Array.isArray(issues.hard) ? issues.hard : []), ...(Array.isArray(issues.context) ? issues.context : [])];
  }
  if (list.length === 0) return '';
  return list
    .map((item) => {
      const token = item.match ? `"${item.match}"` : item.code;
      return `[${item.code}] replace ${token} (${item.hint || item.label})`;
    })
    .join('; ');
}

/**
 * Hard Rule 5: ~13 Khmer characters per second of cue duration, clamped to [6, 78].
 * 0.4s -> 6, 1.0s -> 13, 10s -> 78.
 */
function computeHardKhmerCharBudget(durationSec = 1.5) {
  const num = Number(durationSec);
  if (!Number.isFinite(num) || num <= 0) return 6;
  return Math.min(78, Math.max(6, Math.round(num * 13)));
}

/**
 * Hard Rule 5 (split-sentence redistribution):
 * Distribute a total Khmer character budget across cues proportional to each cue's duration,
 * clamping each cue to its hard [6, 78] budget.
 */
function computeProportionalSplitBudgets(durations = [], totalKhmerChars = null) {
  if (!Array.isArray(durations) || durations.length === 0) return [];
  const safeDurs = durations.map((d) => {
    const n = Number(d);
    return Number.isFinite(n) && n > 0 ? n : 0.4;
  });
  const hardMaxes = safeDurs.map((d) => computeHardKhmerCharBudget(d));
  const totalDur = safeDurs.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(Number(totalKhmerChars)) || Number(totalKhmerChars) <= 0) {
    return hardMaxes;
  }
  const desiredTotal = Number(totalKhmerChars);
  return safeDurs.map((d, i) => {
    const share = Math.round((d / totalDur) * desiredTotal);
    return Math.min(hardMaxes[i], Math.max(6, share));
  });
}

/**
 * Hard Rule 7 (source-name-wins over cast sheet):
 * Given a Chinese name written in the source cue (e.g. "小川"), always romanize that exact
 * source name ("Xiao Chuan") rather than substituting a different name from the cast sheet
 * (e.g. "Lin Chuan" for "林川"). Only uses a cast-sheet spelling when the cast entry's
 * Chinese name matches the exact source Chinese name.
 */
function resolveSourceWinningName(sourceZhName = '', castSheet = []) {
  const cleanSrc = String(sourceZhName || '').trim();
  if (!cleanSrc) return '';

  if (Array.isArray(castSheet)) {
    for (const entry of castSheet) {
      if (!entry || typeof entry !== 'object') continue;
      const entryZh = String(entry.zhName || entry.chineseName || entry.sourceName || '').trim();
      const entryPinyin = String(entry.pinyinName || entry.displayName || entry.name || '').trim();
      if (entryZh && entryZh === cleanSrc && entryPinyin && !hasChineseCharacters(entryPinyin)) {
        return entryPinyin;
      }
    }
  }

  if (hasChineseCharacters(cleanSrc)) {
    return toSpacedAsciiPinyin(cleanSrc);
  }
  return cleanSrc;
}

/**
 * Hard Rule 9: Detect pure non-speech cues (laugh, sigh, sound labels) that must stay empty
 * or marked skipTts: true and never be translated into words TTS will speak.
 */
function isNonSpeechSkipCue(sourceText = '') {
  const clean = String(sourceText || '').trim();
  if (!clean) return true;
  return NON_SPEECH_PURE_RE.test(clean);
}

function buildVoiceForGender(gender) {
  if (gender === 'female') {
    return {
      voiceGender: 'female',
      gender: 'female',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      khmerVoiceId: 'km-KH-SreymomNeural',
      voice: 'km-KH-SreymomNeural',
    };
  }
  return {
    voiceGender: 'male',
    gender: 'male',
    speakerGender: 'MALE',
    voiceId: 'km-KH-PisethNeural',
    khmerVoiceId: 'km-KH-PisethNeural',
    voice: 'km-KH-PisethNeural',
  };
}

/**
 * Hard Rule 8: Decide boy/girl voice per character/speaker cluster across the episode,
 * NOT per-cue pitch alone. Older women (127-144Hz) remain girl/Sreymom; husbands (246-361Hz
 * from neighbor bleed) remain boy/Piseth; a whole speech by one character keeps one gender.
 */
function enforceSpeakerClusterGenderConsistency(segments = [], { defaultGender = 'male', castSheet = [] } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const normDefault = String(defaultGender || 'male').toLowerCase() === 'female' ? 'female' : 'male';

  const castGenderByKey = new Map();
  for (const c of Array.isArray(castSheet) ? castSheet : []) {
    if (!c || typeof c !== 'object') continue;
    const g = String(c.gender || c.voiceGender || '').toLowerCase();
    if (g !== 'female' && g !== 'male') continue;
    for (const k of [c.characterId, c.speakerId, c.name, c.displayName, c.pinyinName, c.zhName]) {
      const clean = String(k || '').trim().toLowerCase();
      if (clean) castGenderByKey.set(clean, g);
    }
  }

  const cloned = segments.map((s) => ({ ...s }));
  const clusters = new Map();

  for (let i = 0; i < cloned.length; i++) {
    const seg = cloned[i];
    if (seg.userOverridden || seg.manualCharacterOverridden || seg.voiceOverride) continue;
    const clusterKey = String(
      seg.characterId || seg.speakerId || seg.speaker || seg.speakerName || ''
    ).trim().toLowerCase();
    if (!clusterKey || clusterKey === 'តួអង្គ' || clusterKey === 'speaker' || clusterKey === 'unknown') continue;

    if (!clusters.has(clusterKey)) {
      clusters.set(clusterKey, {
        key: clusterKey,
        label: String(seg.speaker || seg.speakerName || seg.characterId || '').trim(),
        indices: [],
        femaleVotes: 0,
        maleVotes: 0,
        castGender: null,
        roleGender: null,
      });
    }
    const cluster = clusters.get(clusterKey);
    cluster.indices.push(i);

    if (!cluster.castGender) {
      for (const cand of [seg.characterId, seg.speakerId, seg.speaker, seg.speakerName]) {
        const lk = String(cand || '').trim().toLowerCase();
        if (lk && castGenderByKey.has(lk)) {
          cluster.castGender = castGenderByKey.get(lk);
          break;
        }
      }
    }
    if (!cluster.roleGender) {
      const det = detectSpeakerGender(cluster.label);
      if (det === 'FEMALE') cluster.roleGender = 'female';
      else if (det === 'MALE') cluster.roleGender = 'male';
    }

    const g = String(seg.voiceGender || seg.gender || '').toLowerCase();
    const isBleedSuspect = Boolean(seg.acousticAmbiguous || seg.neighborBleed);
    const weight = isBleedSuspect ? 0.25 : 1;
    if (g === 'female') cluster.femaleVotes += weight;
    else if (g === 'male') cluster.maleVotes += weight;
  }

  for (const cluster of clusters.values()) {
    let winner;
    if (cluster.castGender) {
      winner = cluster.castGender;
    } else if (cluster.roleGender) {
      winner = cluster.roleGender;
    } else if (cluster.femaleVotes > cluster.maleVotes) {
      winner = 'female';
    } else if (cluster.maleVotes > cluster.femaleVotes) {
      winner = 'male';
    } else {
      winner = normDefault;
    }

    const voicePatch = buildVoiceForGender(winner);
    for (const idx of cluster.indices) {
      cloned[idx] = {
        ...cloned[idx],
        ...voicePatch,
      };
    }
  }

  return cloned;
}

/**
 * Hard Rule 10: Targeted self-check before output.
 * Validates:
 *  - count in = count out
 *  - non-speech cues stay empty or skipTts: true
 *  - no cue over its hard duration budget (clamp(round(dur * 13), 6, 78))
 *  - no leftover Chinese / Thai / disallowed English titles
 *  - source-name-wins check
 *  - no invented relationship pronouns (បង/អូន/ឯង) when enforceStrictPronouns is true
 *  - no Tier-A bookish Khmer hits (BOOKISH_KHMER repair trigger via detectBookishKhmerIssues)
 * Returns exact `brokenCueIndices` so ONLY broken cues are repaired (never re-translate good ones).
 */
function runTargetedDubbingSelfCheck(sourceCues = [], translatedCues = [], options = {}) {
  const srcList = Array.isArray(sourceCues) ? sourceCues : [];
  const outList = Array.isArray(translatedCues) ? translatedCues : [];
  const issues = [];
  const brokenSet = new Set();

  const countMatches = srcList.length === outList.length;
  if (!countMatches) {
    issues.push({
      cueIndex: -1,
      code: 'COUNT_MISMATCH',
      detail: `Expected ${srcList.length} cues out, got ${outList.length}.`,
    });
  }

  const len = Math.min(srcList.length, outList.length);
  const expectedNamesByIndex = options.expectedNamesByIndex || {};
  const provenRelationshipIndices = new Set(options.provenRelationshipIndices || []);
  const enforceStrictPronouns = Boolean(options.enforceStrictPronouns);

  for (let i = 0; i < len; i++) {
    const src = srcList[i] || {};
    const out = outList[i] || {};
    const cueIndex = src.index ?? out.index ?? (i + 1);
    const srcText = String(src.text ?? src.chineseText ?? src.originalChineseText ?? '').trim();
    const kmText = String(out.khmerText ?? out.khmerTranslatedText ?? out.textKh ?? out.text ?? '').trim();
    const durationSec = Number(src.durationSec ?? src.duration ?? out.durationSec ?? out.duration ?? 1.5);

    // Rule 9: Non-speech cues stay empty or skipTts
    if (isNonSpeechSkipCue(srcText)) {
      if (kmText && !out.skipTts && !out.skipTTS) {
        issues.push({
          cueIndex,
          code: 'NON_SPEECH_TRANSLATED',
          detail: `Non-speech cue "${srcText}" must stay empty or skipTts=true, got "${kmText}".`,
        });
        brokenSet.add(i);
      }
      continue;
    }

    if (!kmText) {
      issues.push({ cueIndex, code: 'EMPTY_TRANSLATION', detail: `Missing Khmer translation for cue #${cueIndex}.` });
      brokenSet.add(i);
      continue;
    }

    // Rule 5: Hard duration budget
    const hardBudget = computeHardKhmerCharBudget(durationSec);
    if (kmText.length > hardBudget) {
      issues.push({
        cueIndex,
        code: 'OVER_DURATION_BUDGET',
        detail: `Cue #${cueIndex} has ${kmText.length} chars > hard budget ${hardBudget} (${durationSec}s).`,
      });
      brokenSet.add(i);
    }

    // Rule 7 & 10: No leftover Chinese, Thai/Lao, or English titles
    if (HANZI_RE.test(kmText)) {
      issues.push({ cueIndex, code: 'LEFTOVER_CHINESE', detail: `Cue #${cueIndex} contains Chinese characters: "${kmText}".` });
      brokenSet.add(i);
    }
    if (THAI_LAO_RE.test(kmText)) {
      issues.push({ cueIndex, code: 'LEFTOVER_THAI_LAO', detail: `Cue #${cueIndex} contains Thai/Lao script: "${kmText}".` });
      brokenSet.add(i);
    }
    if (DISALLOWED_ENGLISH_TITLES_RE.test(kmText)) {
      issues.push({ cueIndex, code: 'LEFTOVER_ENGLISH_TITLE', detail: `Cue #${cueIndex} contains untranslated English title: "${kmText}".` });
      brokenSet.add(i);
    }

    // Rule 7: Source name wins over cast sheet
    const nameCheck = expectedNamesByIndex[cueIndex] || expectedNamesByIndex[String(cueIndex)];
    if (nameCheck && nameCheck.expectedPinyin) {
      const forbidden = Array.isArray(nameCheck.forbiddenSubstitutions) ? nameCheck.forbiddenSubstitutions : [];
      const hitForbidden = forbidden.find((f) => f && kmText.includes(f));
      if (hitForbidden || !kmText.includes(nameCheck.expectedPinyin)) {
        issues.push({
          cueIndex,
          code: 'SOURCE_NAME_SUBSTITUTED',
          detail: `Cue #${cueIndex} must use source name "${nameCheck.expectedPinyin}"${hitForbidden ? ` (found substituted "${hitForbidden}")` : ''}.`,
        });
        brokenSet.add(i);
      }
    }

    // Rule 3: No invented បង/អូន/ឯង unless proven by cast or dialogue context
    if (enforceStrictPronouns && !provenRelationshipIndices.has(cueIndex) && !provenRelationshipIndices.has(i)) {
      if (RELATIONSHIP_PRONOUN_RE.test(kmText)) {
        issues.push({
          cueIndex,
          code: 'INVENTED_RELATIONSHIP_PRONOUN',
          detail: `Cue #${cueIndex} uses unproven relationship pronoun in "${kmText}".`,
        });
        brokenSet.add(i);
      }
    }

    // Rule 4 & Tier-A Bookish Check (respects genre & isRecap; keeps សូមអញ្ជើញ passing!)
    if (!options.skipBookishCheck) {
      const cueGenre = out.genre || src.genre || options.genre || '';
      const cueIsRecap = Boolean(out.isRecap ?? src.isRecap ?? options.isRecap);
      const bookish = detectBookishKhmerIssues(kmText, {
        genre: cueGenre,
        isRecap: cueIsRecap,
        durationSec,
      });
      if (bookish.totalHard > 0) {
        issues.push({
          cueIndex,
          code: 'BOOKISH_KHMER',
          detail: `Cue #${cueIndex} bookish Khmer: ${formatBookishRepairFeedback(bookish)}`,
          bookishIssues: bookish.hard,
        });
        brokenSet.add(i);
      }
    }
  }

  const brokenCueIndices = [...brokenSet].sort((a, b) => a - b);
  const goodCueIndices = [];
  for (let i = 0; i < len; i++) {
    if (!brokenSet.has(i)) goodCueIndices.push(i);
  }

  return {
    passed: countMatches && issues.length === 0,
    countMatches,
    brokenCueIndices,
    goodCueIndices,
    issues,
  };
}

/**
 * Hard Rule 10: Patch ONLY broken cues in-place; good cues are returned verbatim (same reference/text).
 */
function applyTargetedCueRepairs(translatedCues = [], repairedByArrayIndex = {}) {
  return translatedCues.map((cue, idx) => {
    const hasRepair = Object.prototype.hasOwnProperty.call(repairedByArrayIndex, idx) ||
      Object.prototype.hasOwnProperty.call(repairedByArrayIndex, String(idx));
    if (!hasRepair) return cue;
    const repaired = repairedByArrayIndex[idx] ?? repairedByArrayIndex[String(idx)];
    if (typeof repaired === 'string') {
      return {
        ...cue,
        khmerText: repaired,
        khmerTranslatedText: repaired,
        khmer: repaired,
        textKh: repaired,
      };
    }
    return { ...cue, ...repaired };
  });
}

module.exports = {
  SPOKEN_KHMER_PROMPT_VERSION,
  DRAMA_DUBBING_SYSTEM_PROMPT,
  SPOKEN_KHMER_OPTIONS_INSTRUCTION,
  DUBBING_IDIOM_MAP,
  DUBBING_TITLE_MAP,
  EXTENDED_DUBBING_TITLE_MAP,
  EXTENDED_DUBBING_IDIOM_MAP,
  SPOKEN_KHMER_REPLACEMENTS,
  SPOKEN_KHMER_PARTICLES,
  BOOKISH_KHMER_HARD_RULES,
  BOOKISH_KHMER_CONTEXT_RULES,
  detectBookishKhmerIssues,
  countBookishHits,
  formatBookishRepairFeedback,
  computeHardKhmerCharBudget,
  computeProportionalSplitBudgets,
  resolveSourceWinningName,
  isNonSpeechSkipCue,
  enforceSpeakerClusterGenderConsistency,
  runTargetedDubbingSelfCheck,
  applyTargetedCueRepairs,
};
