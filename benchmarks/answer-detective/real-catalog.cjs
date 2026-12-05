"use strict";

// The QIDs identify the references for the factual answers in this fixture.
// Dates use broad cutoffs. Several questions about one date contribute one likelihood.
const birthYears = [1000, 1500, 1600, 1800, 1900, 1980, 1990, 1995, 2000];
const birthQuestions = Object.fromEntries(birthYears.map((year) => [`birthYear:${year}`, {
  text: `${year}年以降に生まれましたか？`, fromMeasure: { id: "birthYear", cutoff: year },
}]));

const peopleQuestions = {
  bornJapan: { text: "日本で生まれましたか？", evidenceGroup: "birthplace" },
  bornEurope: { text: "ヨーロッパで生まれましたか？", evidenceGroup: "birthplace" },
  bornEastAsia: { text: "東アジアで生まれましたか？", evidenceGroup: "birthplace" },
  bornUSState: { text: "アメリカ合衆国の州で生まれましたか？", evidenceGroup: "birthplace" },
  woman: "女性ですか？",
  music: "主に音楽活動で知られていますか？",
  rap: "ラップを中心とした作品で知られていますか？",
  groupVocals: "ソロ活動のほか、音楽グループの歌唱メンバーとしてもメジャー作品を発表しましたか？",
  disneyRegular: "ディズニー・チャンネルの連続ドラマにレギュラー出演しましたか？",
  vocaloid: "VOCALOIDで制作した楽曲を自身の作品として発表しましたか？",
  government: "政治や国・地域の統治で知られていますか？",
  monarch: "国王や皇帝などの君主として在位しましたか？",
  shogun: "日本で征夷大将軍に任じられましたか？",
  commander: "軍や軍勢を率いたことで知られていますか？",
  writing: "文学作品の著作で知られていますか？",
  longFiction: "長編の物語の著作で知られていますか？",
  art: "絵画や版画などの美術作品で知られていますか？",
  science: "科学や数学の業績で知られていますか？",
  jupiter: "望遠鏡で木星の衛星を発見しましたか？",
  gravitation: "万有引力の法則を提唱した人物ですか？",
  nobel: "ノーベル賞を受賞しましたか？",
  ...birthQuestions,
};

const historical = [
  ["Q263972", "聖徳太子", 574, ["bornJapan", "bornEastAsia", "government"]],
  ["Q231603", "清少納言", 966, ["bornJapan", "bornEastAsia", "woman", "writing"]],
  ["Q81731", "紫式部", 973, ["bornJapan", "bornEastAsia", "woman", "writing", "longFiction"]],
  ["Q463961", "北条政子", 1157, ["bornJapan", "bornEastAsia", "woman", "government"]],
  ["Q171411", "織田信長", 1534, ["bornJapan", "bornEastAsia", "government", "commander"]],
  ["Q171977", "徳川家康", 1543, ["bornJapan", "bornEastAsia", "government", "shogun", "commander"]],
  ["Q378450", "坂本龍馬", 1836, ["bornJapan", "bornEastAsia", "government"]],
  ["Q5586", "葛飾北斎", 1760, ["bornJapan", "bornEastAsia", "art"]],
  ["Q635", "クレオパトラ7世", -69, ["woman", "government", "monarch"]],
  ["Q8409", "アレクサンドロス大王", -356, ["bornEurope", "government", "monarch", "commander"]],
  ["Q4604", "孔子", -551, ["bornEastAsia"]],
  ["Q720", "チンギス・ハン", 1162, ["bornEastAsia", "government", "monarch", "commander"]],
  ["Q7226", "ジャンヌ・ダルク", 1412, ["bornEurope", "woman", "commander"]],
  ["Q762", "レオナルド・ダ・ヴィンチ", 1452, ["bornEurope", "art", "science"]],
  ["Q307", "ガリレオ・ガリレイ", 1564, ["bornEurope", "science", "jupiter"]],
  ["Q935", "アイザック・ニュートン", 1643, ["bornEurope", "science", "gravitation"]],
  ["Q7259", "エイダ・ラブレス", 1815, ["bornEurope", "woman", "science"]],
  ["Q517", "ナポレオン・ボナパルト", 1769, ["bornEurope", "government", "monarch", "commander"]],
  ["Q91", "エイブラハム・リンカーン", 1809, ["bornUSState", "government"]],
  ["Q7186", "マリ・キュリー", 1867, ["bornEurope", "woman", "science", "nobel"]],
];

const singerSources = {
  japan: "https://www.billboard-japan.com/charts/detail?a=artist_year&year=2026",
  grammy: "https://www.grammy.com/news/2026-grammys-nominations-full-winners-nominees-list/",
};
const singers = [
  ["Q11604296", "米津玄師", 1991, ["bornJapan", "bornEastAsia", "vocaloid"]],
  ["Q97031297", "Vaundy", 2000, ["bornJapan", "bornEastAsia"]],
  ["Q27150837", "ちゃんみな", 1998, ["bornEastAsia", "woman", "rap"]],
  ["Q84803821", "藤井風", 1997, ["bornJapan", "bornEastAsia"]],
  ["Q20038377", "あいみょん", 1995, ["bornJapan", "bornEastAsia", "woman"]],
  ["Q41693136", "アイナ・ジ・エンド", 1994, ["bornJapan", "bornEastAsia", "woman", "groupVocals"]],
  ["Q284066", "aiko", 1975, ["bornJapan", "bornEastAsia", "woman"]],
  ["Q96711898", "幾田りら", 2000, ["bornJapan", "bornEastAsia", "woman", "groupVocals"]],
  ["Q104012678", "Ado", 2002, ["bornJapan", "bornEastAsia", "woman"]],
  ["Q1139798", "清水翔太", 1989, ["bornJapan", "bornEastAsia"]],
  ["Q108106738", "オリヴィア・ディーン", 1999, ["bornEurope", "woman"]],
  ["Q7396400", "サブリナ・カーペンター", 1999, ["bornUSState", "woman", "disneyRegular"]],
  ["Q29564107", "ビリー・アイリッシュ", 2001, ["bornUSState", "woman"]],
  ["Q19848", "レディー・ガガ", 1986, ["bornUSState", "woman"]],
  ["Q110281146", "チャペル・ローン", 1998, ["bornUSState", "woman"]],
  ["Q27655344", "ロゼ", 1997, ["woman", "groupVocals"]],
  ["Q1450", "ブルーノ・マーズ", 1985, ["bornUSState", "groupVocals"]],
  ["Q106629186", "ドーチー", 1998, ["bornUSState", "woman", "rap"]],
  ["Q44333953", "バッド・バニー", 1994, ["rap"]],
  ["Q151892", "アリアナ・グランデ", 1993, ["bornUSState", "woman"]],
];

const animalQuestions = {
  mammal: "哺乳類ですか？",
  bird: "鳥類ですか？",
  reptile: "爬虫類ですか？",
  fish: "魚の仲間ですか？",
  backbone: "背骨がありますか？",
  aquatic: "主に水中で暮らすか、潜ってえさをとりますか？",
  ocean: "ふつう海で暮らすか、海でえさをとりますか？",
  flight: "自力で空を飛べますか？",
  egg: "成体の雌は卵を体の外に産みますか？",
  plants: "成体の主食は植物や藻類ですか？",
  africa: "野生の個体がアフリカ大陸に生息しますか？",
  australia: "野生の個体がオーストラリア大陸に自然分布しますか？",
  cold: "種全体として、主な生息地は北極または南極周辺ですか？",
  tree: "木の上で過ごすことが多いですか？",
  underground: "地下の巣穴で一生の大半を過ごしますか？",
  domestic: "家畜化された種ですか？",
  neck: "首の長さがよく知られている特徴ですか？",
  trunk: "物をつかめる長い鼻がありますか？",
  baleen: "歯の代わりにクジラひげを使ってえさをとりますか？",
  shell: "硬い甲羅がありますか？",
  arms: "吸盤の付いた8本の腕がありますか？",
};

const animals = [
  ["Q33602", "ジャイアントパンダ", ["mammal", "backbone", "plants"]],
  ["Q33609", "ホッキョクグマ", ["mammal", "backbone", "cold"]],
  ["Q36101", "コアラ", ["mammal", "backbone", "plants", "australia", "tree"]],
  ["Q15343", "カモノハシ", ["mammal", "backbone", "aquatic", "egg", "australia"]],
  ["Q270098", "オオカンガルー", ["mammal", "backbone", "plants", "australia"]],
  ["Q36557", "アフリカサバンナゾウ", ["mammal", "backbone", "plants", "africa", "trunk"]],
  ["Q27497247", "マサイキリン", ["mammal", "backbone", "plants", "africa", "neck"]],
  ["Q23907", "チーター", ["mammal", "backbone", "africa"]],
  ["Q146", "イエネコ", ["mammal", "backbone", "domestic"]],
  ["Q276290", "ハダカデバネズミ", ["mammal", "backbone", "plants", "africa", "underground"]],
  ["Q131538", "カピバラ", ["mammal", "backbone", "aquatic", "plants"]],
  ["Q42196", "シロナガスクジラ", ["mammal", "backbone", "aquatic", "ocean", "baleen"]],
  ["Q26843", "シャチ", ["mammal", "backbone", "aquatic", "ocean"]],
  ["Q161829", "コウテイペンギン", ["bird", "backbone", "aquatic", "ocean", "egg", "cold"]],
  ["Q17592", "ダチョウ", ["bird", "backbone", "egg", "plants", "africa", "neck"]],
  ["Q18700", "ハシビロコウ", ["bird", "backbone", "flight", "egg", "africa"]],
  ["Q127216", "ハクトウワシ", ["bird", "backbone", "flight", "egg"]],
  ["Q4504", "コモドオオトカゲ", ["reptile", "backbone", "egg"]],
  ["Q199458", "アオウミガメ", ["reptile", "backbone", "aquatic", "ocean", "egg", "plants", "shell"]],
  ["Q22718", "ウーパールーパー", ["backbone", "aquatic", "egg"]],
  ["Q80378", "ジンベエザメ", ["fish", "backbone", "aquatic", "ocean"]],
  ["Q1126155", "カクレクマノミ", ["fish", "backbone", "aquatic", "ocean", "egg"]],
  ["Q912404", "ミズダコ", ["aquatic", "ocean", "egg", "arms"]],
  ["Q26864", "ミズクラゲ", ["aquatic", "ocean"]],
  ["Q212398", "オオカバマダラ", ["flight", "egg", "plants"]],
];

const placeQuestions = {
  japan: { text: "日本にありますか？", evidenceGroup: "location" },
  eastAsia: { text: "東アジアにありますか？", evidenceGroup: "location" },
  europe: { text: "ヨーロッパにありますか？", evidenceGroup: "location" },
  americas: { text: "南北アメリカ大陸またはその沿岸・カリブ海の島にありますか？", evidenceGroup: "location" },
  africa: { text: "アフリカにありますか？", evidenceGroup: "location" },
  tokyo: { text: "東京都にありますか？", evidenceGroup: "location" },
  kansai: { text: "日本の近畿地方にありますか？", evidenceGroup: "location" },
  building: "人工の建造物や遺跡ですか？",
  castle: "日本の城ですか？",
  religious: "寺院または神社として使われてきた場所ですか？",
  tower: "独立した塔ですか？",
  highTower: "地上からの建造物の高さが400mを超えますか？",
  bellTower: "鐘楼として建てられましたか？",
  sculpture: "像そのものか、像が並ぶ場所として知られていますか？",
  ruin: "古い建造物の遺跡として知られていますか？",
  amphitheatre: "古代の円形闘技場ですか？",
  island: "場所そのものが島ですか？",
  peninsula: "場所そのものが半島ですか？",
  ocean: "海に囲まれているか、海の中にある場所ですか？",
  mountain: "山または山地ですか？",
  volcano: "火山そのものですか？",
  gorge: "峡谷として知られていますか？",
  falls: "滝として知られていますか？",
};

const places = [
  ["Q188754", "姫路城", ["japan", "eastAsia", "kansai", "building", "castle"]],
  ["Q739612", "松本城", ["japan", "eastAsia", "building", "castle"]],
  ["Q191763", "厳島神社", ["japan", "eastAsia", "building", "religious"]],
  ["Q270983", "金閣寺", ["japan", "eastAsia", "kansai", "building", "religious"]],
  ["Q183536", "東京タワー", ["japan", "eastAsia", "tokyo", "building", "tower"]],
  ["Q57965", "東京スカイツリー", ["japan", "eastAsia", "tokyo", "building", "tower", "highTower"]],
  ["Q39231", "富士山", ["japan", "eastAsia", "mountain", "volcano"]],
  ["Q242176", "屋久島", ["japan", "eastAsia", "island", "ocean"]],
  ["Q501638", "白神山地", ["japan", "eastAsia", "mountain"]],
  ["Q629238", "知床半島", ["japan", "eastAsia", "peninsula"]],
  ["Q118841", "グランドキャニオン", ["americas", "gorge"]],
  ["Q7343", "グレートバリアリーフ", ["ocean"]],
  ["Q36332", "イグアスの滝", ["americas", "falls"]],
  ["Q43278", "ヴィクトリアの滝", ["africa", "falls"]],
  ["Q513", "エベレスト", ["eastAsia", "mountain"]],
  ["Q9141", "タージ・マハル", ["building"]],
  ["Q676203", "マチュ・ピチュ", ["americas", "building", "ruin"]],
  ["Q14452", "イースター島", ["island", "ocean", "sculpture"]],
  ["Q9202", "自由の女神像", ["americas", "building", "sculpture"]],
  ["Q243", "エッフェル塔", ["europe", "building", "tower"]],
  ["Q39054", "ピサの斜塔", ["europe", "building", "tower", "bellTower"]],
  ["Q10285", "コロッセオ", ["europe", "building", "ruin", "amphitheatre"]],
  ["Q37200", "ギザの大ピラミッド", ["africa", "building", "ruin"]],
  ["Q12501", "万里の長城", ["eastAsia", "building", "ruin"]],
  ["Q39671", "ストーンヘンジ", ["europe", "building", "ruin"]],
];

const objectQuestions = {
  portable: "ふつう片手で持ち運べますか？",
  paper: "紙に書く、消す、切る、留めるなどの作業に使いますか？",
  writing: "文字や絵を描くために使いますか？",
  erase: "紙に書いた跡を消すために使いますか？",
  blades: "2枚の刃をかみ合わせて切る道具ですか？",
  staple: "金属製の針で紙を留める道具ですか？",
  rain: "雨を防ぐために使いますか？",
  container: "液体を入れる容器ですか？",
  insulation: "入れた液体の温度を保つため、断熱構造を持ちますか？",
  electric: "本来の用途で電気を使いますか？",
  light: "周囲を照らすために使いますか？",
  length: "物の長さを測るために使いますか？",
  lens: "レンズを通して遠くの物を見るために使いますか？",
};

const objects = [
  ["Q14674", "鉛筆", ["paper", "writing"]],
  ["Q171888", "消しゴム", ["paper", "erase"]],
  ["Q40847", "はさみ", ["paper", "blades"]],
  ["Q489157", "ホチキス", ["paper", "staple"]],
  ["Q41607", "傘", ["rain"]],
  ["Q23664", "魔法瓶", ["container", "insulation"]],
  ["Q107444", "電気ケトル", ["container", "electric"]],
  ["Q235783", "懐中電灯", ["electric", "light"]],
  ["Q214649", "巻尺", ["length"]],
  ["Q102626", "双眼鏡", ["lens"]],
];

function fixedCandidate(id, name, group, yes) {
  return { id, name, group, yes: new Set(yes), sourceUrl: `https://www.wikidata.org/wiki/${id}`, builtIn: true };
}

function person([id, name, birthYear, yes], group, recentSourceUrl) {
  const candidate = fixedCandidate(id, name, group, recentSourceUrl ? [...yes, "music"] : yes);
  return { ...candidate, recentSourceUrl, measurements: { birthYear: { value: birthYear, url: candidate.sourceUrl } } };
}

function theme(label, questions, entries) {
  const attributes = Object.entries(questions).map(([id, value]) => typeof value === "string" ? { id, text: value } : { id, ...value });
  const candidates = entries.map(({ yes, ...candidate }) => ({
    ...candidate,
    facts: Object.fromEntries(attributes.map(({ id, fromMeasure }) => [id, fromMeasure ?
      candidate.measurements[fromMeasure.id].value >= fromMeasure.cutoff : yes.has(id)])),
  }));
  return { label, attributes, candidates, measures: [], examples: candidates.slice(0, 2).map(({ name }) => name) };
}

const realCatalog = {
  animals: theme("動物", animalQuestions, animals.map(([id, name, yes]) => fixedCandidate(id, name, "animals", yes))),
  people: theme("人物", peopleQuestions, [
    ...historical.map((row) => person(row, "historical")),
    ...singers.map((row, index) => person(row, "singers", index < 10 ? singerSources.japan : singerSources.grammy)),
  ]),
  places: theme("名所", placeQuestions, places.map(([id, name, yes]) => fixedCandidate(id, name, "places", yes))),
  objects: theme("道具", objectQuestions, objects.map(([id, name, yes]) => fixedCandidate(id, name, "objects", [...yes, "portable"]))),
};

module.exports = { realCatalog };
