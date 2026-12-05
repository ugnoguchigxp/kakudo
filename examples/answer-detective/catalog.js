((root) => {
  "use strict";

  function theme(label, examples, questions, entries, measures = []) {
    const attributes = Object.entries(questions).map(([id, question]) => (
      typeof question === "string" ? { id, text: question } : { id, ...question }
    ));
    const candidates = entries.map(([id, name, yes, unknown = []]) => ({
      id,
      name,
      builtIn: true,
      facts: Object.fromEntries(attributes.flatMap(({ id, measureId, adaptiveOnly }) => (
        measureId || unknown.includes(id) || (adaptiveOnly && !yes.includes(id)) ? [] : [[id, yes.includes(id)]]
      ))),
    }));
    return { label, examples, attributes, candidates, measures };
  }

  const baseballClubs = [
    ["fightersPlayer", "北海道日本ハムファイターズ", "パ"],
    ["eaglesPlayer", "東北楽天ゴールデンイーグルス", "パ"],
    ["lionsPlayer", "埼玉西武ライオンズ", "パ"],
    ["marinesPlayer", "千葉ロッテマリーンズ", "パ"],
    ["buffaloesPlayer", "オリックス・バファローズ", "パ"],
    ["hawksPlayer", "福岡ソフトバンクホークス", "パ"],
    ["giantsPlayer", "読売ジャイアンツ", "セ"],
    ["swallowsPlayer", "東京ヤクルトスワローズ", "セ"],
    ["baystarsPlayer", "横浜DeNAベイスターズ", "セ"],
    ["dragonsPlayer", "中日ドラゴンズ", "セ"],
    ["tigersPlayer", "阪神タイガース", "セ"],
    ["carpPlayer", "広島東洋カープ", "セ"],
  ];

  const baseballClubQuestions = Object.fromEntries(baseballClubs.map(([id, club, league]) => [id, {
    text: `${club}で選手として一軍に出場しましたか？`,
    topic: "baseball", requires: "npb", extended: true, searchTopic: true, club, requireMatch: true,
    ...(league === "パ" ? { excludeWhenNo: "pacificLeague" } : {}),
  }]));

  const themes = {
    animals: theme("動物", ["キリン", "コウテイペンギン"], {
      mammal: "哺乳類ですか？",
      aquatic: "主に水中で暮らすか、水中でえさをとりますか？",
      flight: "翼で空を飛べますか？",
      fourLegs: "主に地上を4本の脚で歩きますか？",
      feather: "羽毛がありますか？",
      egg: "卵を産んで子孫を残しますか？",
      heavy: "成体の体重は、ふつう50kg以上ですか？",
      pet: "家庭でペットとしてよく飼われますか？",
      meat: "主にほかの動物を食べますか？",
      teeth: "大人の個体はあごに歯がありますか？",
      backbone: "背骨がありますか？",
      longNeck: "首の長さが特徴としてよく知られていますか？",
      claws: "爪を引っ込められますか？",
    }, [
      ["elephant", "アフリカゾウ", ["mammal", "fourLegs", "heavy", "teeth", "backbone"]],
      ["giraffe", "キリン", ["mammal", "fourLegs", "heavy", "teeth", "backbone", "longNeck"]],
      ["cat", "イエネコ", ["mammal", "fourLegs", "pet", "meat", "teeth", "backbone", "claws"]],
      ["dog", "イヌ", ["mammal", "fourLegs", "pet", "teeth", "backbone"], ["meat"]],
      ["bat", "アブラコウモリ", ["mammal", "flight", "meat", "teeth", "backbone"]],
      ["dolphin", "ハンドウイルカ", ["mammal", "aquatic", "heavy", "meat", "teeth", "backbone"]],
      ["whale", "シロナガスクジラ", ["mammal", "aquatic", "heavy", "meat", "backbone"]],
      ["penguin", "コウテイペンギン", ["aquatic", "feather", "egg", "meat", "backbone"]],
      ["sparrow", "スズメ", ["flight", "feather", "egg", "backbone"]],
      ["turtle", "アカウミガメ", ["aquatic", "egg", "heavy", "meat", "backbone"]],
      ["clownfish", "カクレクマノミ", ["aquatic", "egg", "teeth", "backbone"], ["meat"]],
      ["octopus", "マダコ", ["aquatic", "egg", "meat"]],
    ], [{ id: "massKg", label: "成体の代表的な体重（kg）", question: "成体の体重は、ふつう{value}kg以上ですか？", min: 1, max: 200000, step: 10 }]),
    people: theme("人物", ["大谷翔平", "紫式部", "桃太郎"], {
      real: { text: "実在の人物ですか？", cluster: "existence", opening: 1, adaptiveOnly: true, fictional: true },
      japan: { text: "日本の人物ですか？", cluster: "region", opening: 2, evidenceGroup: "region", searchTerms: "日本" },
      workJapan: {
        text: "日本の作品や伝承に由来する人物ですか？", cluster: "region", opening: 2, fictional: true,
        when: { real: "no" }, adaptiveOnly: true,
      },
      woman: { text: "女性ですか？", cluster: "gender", opening: 3, fictional: true },
      historical: {
        text: "主に20世紀より前に活躍した人物ですか？", cluster: "period", opening: 4,
        evidenceGroup: "activityPeriod", adaptiveOnly: true, searchTerms: "1900年以前",
      },
      fromWork: {
        text: "小説・漫画・映画などの創作作品に由来する人物ですか？", cluster: "origin", opening: 4, fictional: true,
        when: { real: "no" }, adaptiveOnly: true,
      },
      mangaOrAnime: {
        text: "漫画やアニメに登場することで知られていますか？", cluster: "origin", opening: 5, fictional: true,
        when: { fromWork: "yes" }, adaptiveOnly: true, searchTopic: true,
      },
      folklore: {
        text: "昔話や神話に登場する人物ですか？", cluster: "origin", opening: 5, fictional: true,
        when: { fromWork: "no" }, adaptiveOnly: true, searchTopic: true,
      },
      europe: {
        text: "主にヨーロッパで活躍した人物ですか？", cluster: "region", opening: 5,
        when: { japan: "no" }, adaptiveOnly: true, evidenceGroup: "region", searchTerms: "ヨーロッパ",
      },
      northAmerica: {
        text: "主に北アメリカで活躍した人物ですか？", cluster: "region", opening: 6,
        when: { europe: "no" }, adaptiveOnly: true, evidenceGroup: "region", searchTerms: "北アメリカ",
      },
      unitedStates: {
        text: "主にアメリカ合衆国で活躍した人物ですか？", cluster: "region", opening: 7,
        when: { northAmerica: "yes" }, adaptiveOnly: true, evidenceGroup: "region",
        searchTopic: true, requireMatch: true, searchTerms: "アメリカ合衆国", identityScope: "country",
      },
      southAmerica: {
        text: "主に南アメリカで活躍した人物ですか？", cluster: "region", opening: 7,
        when: { northAmerica: "no" }, adaptiveOnly: true, evidenceGroup: "region", searchTopic: true, searchTerms: "南アメリカ",
      },
      beforeKamakura: {
        text: "主な活躍は鎌倉時代より前ですか？", cluster: "period", opening: 5, evidenceGroup: "activityPeriod",
        when: { historical: "yes", japan: "yes" }, adaptiveOnly: true,
      },
      beforeHeian: {
        text: "主な活躍は平安時代より前ですか？", cluster: "period", opening: 6, evidenceGroup: "activityPeriod",
        when: { beforeKamakura: "yes" }, adaptiveOnly: true,
      },
      asuka: {
        text: "飛鳥時代に活躍した人物ですか？", cluster: "period", opening: 7, evidenceGroup: "activityPeriod",
        when: { beforeHeian: "yes" }, adaptiveOnly: true, searchTopic: true, requireMatch: true, searchTerms: "飛鳥時代",
      },
      recent: { text: "1980年以降に生まれましたか？", fromMeasure: { id: "birthYear", cutoff: 1980 } },
      modern: { text: "20世紀以降に生まれましたか？", fromMeasure: { id: "birthYear", cutoff: 1901 } },
      edo: {
        text: "日本の江戸時代に活躍した人物ですか？", cluster: "period", opening: 6, evidenceGroup: "activityPeriod",
        when: { beforeKamakura: "no" }, adaptiveOnly: true, searchTopic: true, requireMatch: true, searchTerms: "江戸時代",
      },
      sengoku: {
        text: "日本の戦国時代に活躍した人物ですか？", cluster: "period", opening: 7, evidenceGroup: "activityPeriod",
        when: { beforeKamakura: "no", edo: "no" }, adaptiveOnly: true, searchTopic: true, requireMatch: true,
        followUps: ["government", "military"], searchTerms: "戦国時代 日本",
      },
      "birthYear:1601": {
        text: "17世紀（1601年）以降に生まれましたか？", measureId: "birthYear", cutoff: 1601,
        adaptiveOnly: true, scope: true, when: { modern: "no", "birthYear:1801": "no" },
      },
      "birthYear:1500": {
        text: "1500年以降に生まれましたか？", measureId: "birthYear", cutoff: 1500,
        adaptiveOnly: true, scope: true, when: { "birthYear:1601": "no" },
      },
      sport: {
        text: "主にスポーツ選手として知られていますか？", searchTopic: true, followUps: ["baseball"],
        evidenceGroup: "competition", excludeWhen: "baseball", cluster: "field", scope: true, scopeOrder: 1,
        lowerPriorityWhen: { id: "historical", answer: "yes" },
      },
      baseball: {
        text: "野球で活躍した人物ですか？", topic: "baseball", locksTopic: true, searchTopic: true, requireMatch: true,
        evidenceGroup: "competition", followUps: ["japan", "npb"],
      },
      shogi: { text: "将棋のプロ棋士ですか？", topic: "shogi", searchTopic: true },
      animation: { text: "アニメーションの制作で知られていますか？", topic: "art", searchTopic: true },
      manga: { text: "主に漫画家として知られていますか？", topic: "art", searchTopic: true },
      literature: { text: "小説・物語・戯曲などの著作で知られていますか？", topic: "art", narrowsTopic: true, searchTopic: true, cluster: "field", scope: true, scopeOrder: 5 },
      science: {
        text: "科学や数学の業績で知られていますか？", topic: "science", narrowsTopic: true, searchTopic: true, cluster: "field", scope: true, scopeOrder: 2,
        lowerPriorityWhen: { id: "historical", answer: "yes", penalty: 2 }, followUps: ["japan", "woman", "invention"],
      },
      government: {
        text: "政治や国・地域の統治で知られていますか？", topic: "government", narrowsTopic: true, searchTopic: true,
        cluster: "field", adaptiveOnly: true, scope: true, scopeOrder: 3, searchTerms: "政治家 統治",
        followUps: ["president", "reigned", "regent", "royalFamily"],
      },
      president: {
        text: "国の大統領を務めましたか？", cluster: "role", topic: "government", scope: true, adaptiveOnly: true,
        when: { government: "yes" }, excludeWhen: "japan", searchTopic: true, searchTerms: "大統領",
        followUps: ["firstPresident", "military"],
      },
      firstPresident: {
        text: "その国の初代大統領でしたか？", cluster: "role", topic: "government", scope: true, adaptiveOnly: true,
        when: { president: "yes" }, searchTopic: true, searchTerms: "初代大統領", identifiesWithin: "country",
      },
      reigned: {
        text: "天皇や国王などの君主として即位しましたか？", cluster: "role", topic: "government", scope: true, adaptiveOnly: true,
        when: { historical: "yes", government: "yes" }, excludeWhen: ["sengoku", "president"], searchTopic: true,
      },
      regent: {
        text: "摂政を務めたとされていますか？", cluster: "role", topic: "government", scope: true, adaptiveOnly: true, searchTopic: true,
        when: { historical: "yes", government: "yes", reigned: "no" }, excludeWhen: "president", searchTerms: "摂政",
      },
      royalFamily: {
        text: "皇族や王族の一員でしたか？", cluster: "role", topic: "government", scope: true, adaptiveOnly: true,
        when: { historical: "yes", government: "yes", reigned: "no" }, excludeWhen: ["regent", "president"],
      },
      military: {
        text: "軍や軍勢を率いたことで知られていますか？", cluster: "role", topic: "government", adaptiveOnly: true, scope: true,
        scopeOrder: 6, excludeWhen: "regent", searchTopic: true, searchTerms: "軍 指揮",
      },
      business: {
        text: "会社の創業や経営で知られていますか？", topic: "business", narrowsTopic: true, adaptiveOnly: true, cluster: "field", scope: true, scopeOrder: 4,
        lowerPriorityWhen: { id: "historical", answer: "yes" },
      },
      music: {
        text: "主に音楽活動で知られていますか？", topic: "music", narrowsTopic: true, searchTopic: true,
        adaptiveOnly: true, cluster: "field", scope: true, followUps: ["recent", "birthYear:2000"],
      },
      "birthYear:2000": {
        text: "2000年以降に生まれましたか？", measureId: "birthYear", cutoff: 2000, topic: "music",
        requires: "music", adaptiveOnly: true,
      },
      screen: { text: "主に映画やテレビへの出演で知られていますか？", topic: "art", adaptiveOnly: true, cluster: "field", scope: true, excludeWhen: "historical" },
      visualArt: { text: "主に絵画や彫刻などの美術作品で知られていますか？", topic: "art", adaptiveOnly: true, cluster: "field", scope: true },
      nobel: { text: "ノーベル賞を受賞しましたか？", topic: "nobel", fromMeasure: { id: "nobelYear", cutoff: 1901 } },
      "birthYear:1801": {
        text: "1801年（19世紀の始まり）以降に生まれましたか？", measureId: "birthYear", cutoff: 1801,
        requires: "science", adaptiveScope: true, scope: true, excludeWhen: "modern", followUps: ["birthYear:1850"],
      },
      "birthYear:1850": {
        text: "1850年以降に生まれましたか？", measureId: "birthYear", cutoff: 1850,
        topic: "science", requires: "birthYear:1801", excludeWhen: "modern",
      },
      invention: {
        text: "機械や装置の発明・製作で知られていますか？", topic: "science", extended: true, searchTopic: true,
        followUps: ["electricalInventions"], searchTerms: "装置 発明 製作",
      },
      electricalInventions: {
        text: "電気を使う装置の発明・製作で知られていますか？", topic: "science", extended: true, searchTopic: true,
        requires: "invention", followUps: ["acMotor"], searchTerms: "電気 装置 製作 復元",
      },
      acMotor: {
        text: "交流モーターの発明で知られていますか？", topic: "science", extended: true, searchTopic: true, requires: "electricalInventions",
        searchTerms: "交流モーター 発明",
      },
      relativity: { text: "相対性理論を提唱した人物ですか？", topic: "science", extended: true, requires: "science", distinguishes: true },
      radioactivity: { text: "放射能の研究で知られていますか？", topic: "science", extended: true, requires: "science" },
      npb: {
        text: "日本のプロ野球（NPB）の一軍で選手として出場しましたか？", topic: "baseball", requires: "baseball",
        extended: true, searchTopic: true, requireMatch: true, evidenceGroup: "competition", followUps: ["pacificLeague", "infielder"],
      },
      pacificLeague: {
        text: "パ・リーグの球団で一軍の試合に出場しましたか？", topic: "baseball", requires: "npb",
        extended: true, searchTopic: true, evidenceGroup: "competition",
      },
      infielder: {
        text: "守備の主なポジションは内野手でしたか？", topic: "baseball", requires: "baseball",
        extended: true, searchTopic: true, requireMatch: true,
      },
      ...baseballClubQuestions,
      majorLeague: { text: "米国のメジャーリーグで選手としてプレーしましたか？", topic: "baseball", extended: true, requires: "baseball" },
      pitcher: { text: "プロ野球の投手として活躍しましたか？", topic: "baseball", extended: true, requires: "baseball" },
      seriesMvp2009: { text: "2009年のワールドシリーズでMVPを受賞しましたか？", topic: "baseball", extended: true, requires: "baseball", distinguishes: true },
      npb868: { text: "日本のプロ野球で通算868本塁打を記録しましたか？", topic: "baseball", extended: true, requires: "baseball", distinguishes: true },
    }, [
      ["ohtani", "大谷翔平", ["japan", "recent", "modern", "sport", "baseball", "npb", "pacificLeague", "fightersPlayer", "majorLeague", "pitcher"]],
      ["ichiro", "イチロー", ["japan", "modern", "sport", "baseball", "npb", "pacificLeague", "buffaloesPlayer", "majorLeague"]],
      ["hideki-matsui", "松井秀喜", ["japan", "modern", "sport", "baseball", "npb", "majorLeague", "giantsPlayer", "seriesMvp2009"]],
      ["nomo", "野茂英雄", ["japan", "modern", "sport", "baseball", "npb", "pacificLeague", "majorLeague", "pitcher"]],
      ["oh", "王貞治", ["modern", "sport", "baseball", "npb", "infielder", "giantsPlayer", "npb868"], ["japan"]],
      ["nagashima", "長嶋茂雄", ["japan", "modern", "sport", "baseball", "npb", "infielder", "giantsPlayer"]],
      ["fujii", "藤井聡太", ["japan", "recent", "modern", "shogi"]],
      ["habu", "羽生善治", ["japan", "modern", "shogi"]],
      ["miyazaki", "宮崎駿", ["japan", "modern", "animation"]],
      ["tezuka", "手塚治虫", ["japan", "modern", "animation", "manga"]],
      ["murasaki", "紫式部", ["japan", "literature", "woman"]],
      ["soseki", "夏目漱石", ["japan", "literature"]],
      ["curie", "マリー・キュリー", ["science", "nobel", "woman", "radioactivity"]],
      ["einstein", "アルベルト・アインシュタイン", ["science", "nobel", "relativity"]],
      ["shakespeare", "ウィリアム・シェイクスピア", ["literature"]],
      ["lovelace", "エイダ・ラブレス", ["science", "woman"]],
    ].map(([id, name, yes, unknown]) => [id, name, [...yes, "real"], unknown]), [
      { id: "birthYear", label: "西暦の生年（紀元前は負の値）", question: "{value}年以降に生まれましたか？", negativeQuestion: "紀元前{value}年以降に生まれましたか？", min: -3000, max: 2100, step: 10 },
      { id: "nobelYear", label: "最初にノーベル賞を受賞した西暦の年", question: "{value}年以降に初めてノーベル賞を受賞しましたか？", min: 1901, max: 2100, step: 10, topic: "nobel" },
    ]),
    objects: theme("道具", ["鉛筆", "トースター"], {
      electric: "一般的な製品は電気で動きますか？",
      paper: "紙と一緒に使うことが多いですか？",
      writing: "主に文字や絵をかくために使いますか？",
      ink: "インクを使って文字や絵をかきますか？",
      cuts: "主に物を切るために使いますか？",
      kitchen: "主に台所で使いますか？",
      heats: "食材や水などを加熱するために使いますか？",
      water: "水を沸かすか、雨をよけるための道具ですか？",
      wear: "ふつうは身につけて使いますか？",
      clock: "主に時刻を知ったり知らせたりするために使いますか？",
      calculator: "数の計算をすることが主な用途ですか？",
    }, [
      ["pencil", "鉛筆", ["paper", "writing"]],
      ["pen", "ボールペン", ["paper", "writing", "ink"]],
      ["scissors", "はさみ", ["paper", "cuts"]],
      ["stapler", "ステープラー", ["paper"]],
      ["umbrella", "傘", ["water"]],
      ["watch", "腕時計", ["electric", "wear", "clock"]],
      ["alarm", "目覚まし時計", ["electric", "clock"]],
      ["calculator", "電卓", ["electric", "calculator"]],
      ["kettle", "電気ケトル", ["electric", "kitchen", "heats", "water"]],
      ["pan", "フライパン", ["kitchen", "heats"]],
      ["toaster", "トースター", ["electric", "kitchen", "heats"]],
      ["fridge", "冷蔵庫", ["electric", "kitchen"]],
    ]),
    places: theme("名所", ["富士山", "東京タワー"], {
      japan: "日本にありますか？",
      tokyo: "東京都にありますか？",
      built: "名所の中心は人が造った建造物ですか？",
      tower: "塔として建てられた構造物ですか？",
      tall: "造られた構造物の全高は150mを超えますか？",
      veryTall: "造られた構造物の全高は500mを超えますか？",
      shrine: "寺院や神社ですか？",
      island: "本土から橋や船で渡る小島にありますか？",
      defense: "防衛のために造られましたか？",
      modern: "現在の建造物は20世紀以降に完成しましたか？",
    }, [
      ["fuji", "富士山", ["japan"]],
      ["tokyo-tower", "東京タワー", ["japan", "tokyo", "built", "tower", "tall", "modern"]],
      ["skytree", "東京スカイツリー", ["japan", "tokyo", "built", "tower", "tall", "veryTall", "modern"]],
      ["himeji", "姫路城", ["japan", "built", "defense"]],
      ["kiyomizu", "清水寺", ["japan", "built", "shrine"]],
      ["itsukushima", "厳島神社", ["japan", "built", "shrine", "island"]],
      ["clock-tower", "札幌時計台", ["japan", "built"]],
      ["tsutenkaku", "通天閣", ["japan", "built", "tower", "modern"]],
      ["eiffel", "エッフェル塔", ["built", "tower", "tall"]],
      ["liberty", "自由の女神像", ["built", "island"]],
      ["great-wall", "万里の長城", ["built", "defense"]],
      ["uluru", "ウルル", []],
    ], [{ id: "builtHeight", label: "人工構造物の全高（m）", question: "造られた構造物の全高は{value}m以上ですか？", min: 1, max: 2000, step: 25 }]),
  };

  if (typeof module === "object" && module.exports) module.exports = themes;
  else root.DetectiveCatalog = themes;
})(globalThis);
