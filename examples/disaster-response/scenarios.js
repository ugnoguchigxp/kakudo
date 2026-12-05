((root, factory) => {
  const common = typeof module === "object" && module.exports;
  const ledger = common ? require("./ledger-data.js") : root.disasterLedgerData;
  const scenarios = factory(ledger);
  if (common) module.exports = scenarios;
  else root.disasterScenarios = scenarios;
})(globalThis, (ledger) => {
  "use strict";

  const horizon = 120;
  const duration = 30;
  const initialDuration = 5;
  const seed = 1205;
  const maxSeed = 0xffffffff;
  const scale = 10_000;
  const arrivals = [24, 56, 72, 48].map((count, index) => ({ time: index * duration, count }));
  const population = arrivals.reduce((sum, { count }) => sum + count, 0);
  const phases = {
    triage: { name: "受付評価", minutes: 1 },
    aid: { name: "応急処置", minutes: initialDuration },
    stabilize: { name: "投薬・安定化", minutes: 20 },
    surgery: { name: "緊急手術" },
    recovery: { name: "術後監視", minutes: 25 },
    observe: { name: "経過観察", minutes: 25 },
  };
  const staffing = [
    { id: "triage", name: "受付・再トリアージ", staff: "救急医1・看護師2", count: 3, teams: 2 },
    { id: "aid", name: "応急処置", staff: "救急医2・看護師4", count: 6, teams: 2 },
    { id: "stabilize", name: "投薬・安定化", staff: "救急医1・看護師2・薬剤師1", count: 4, teams: 2 },
    { id: "surgery", name: "緊急手術", staff: "外科医2・麻酔科医1・手術室看護師2", count: 5, teams: 1 },
    { id: "observe", name: "術後監視・経過観察", staff: "看護師2", count: 2, teams: 2 },
  ];
  const intakeTypes = { trauma: "外傷", medical: "内科急変", minor: "軽症" };
  const fields = [
    { id: "capacity", estimate: "E-001", title: "基準の救急ベッド", question: "救急外来にはベッドが何床ありますか？" },
    { id: "arrivalDelay", estimate: "E-002", title: "到着までの追加遅れ", unit: "分", question: "搬入に何分の追加の遅れを見込みますか？" },
    { id: "criticalShare", estimate: "E-003", title: "重体割合（想定）", unit: "%" },
    { id: "bloodStock", estimate: "E-004", title: "血液備蓄", unit: "訓練単位" },
    { id: "operability", estimate: "E-005", title: "救急ベッド稼働率" },
    { id: "initialCapacity", estimate: "E-006", title: "応急処置用ベッド" },
    { id: "monitors", estimate: "E-007", title: "共用モニター" },
    { id: "surgeryRooms", estimate: "E-008", title: "手術室" },
    { id: "recoveryBeds", estimate: "E-009", title: "術後監視ベッド" },
    { id: "surgeryMinutes", estimate: "E-010", title: "手術室の占有時間", step: 5 },
  ].map(({ estimate, ...field }) => ({ ...field, ...ledger.estimates[estimate], estimate }));
  const operationalFields = fields.filter(({ question }) => question);
  const defaults = Object.fromEntries(fields.map(({ id, typical }) => [id, typical]));

  const dispositions = [
    { id: "urgent", name: "早期に救命処置", note: "待つほど処置の効果が下がる" },
    { id: "delayed", name: "待機後に処置", note: "後の時間帯にも処置の効果がある" },
    { id: "observe", name: "経過観察", note: "軽症や状態が落ち着いた合成症例" },
    { id: "support", name: "救命効果なし（モデル上）", note: "支援・ケアへ。救急処置による効果は0と仮定" },
  ];

  // These profiles create fictional cases and response curves for the exercise.
  const cohorts = [
    {
      id: "breathing", severity: "critical", name: "到着時に呼吸なし", weight: 16,
      sites: ["頭部", "胸部", "頭部と胸部"], keySign: "呼吸していない", symptoms: ["呼びかけに反応なし", "皮下出血", "顔面の傷", "胸部に圧迫痕"],
      breathing: 94, compression: 18, bleeding: 24, elapsed: 10, base: 1100, gain: 2800, earlyGain: 4800, decay: 15,
    },
    {
      id: "compression", severity: "critical", name: "胸部圧迫と呼吸の異常", weight: 14,
      sites: ["胸部", "脇腹", "胸部と肩"], keySign: "胸を圧迫された", symptoms: ["息苦しさ", "圧痛", "呼吸の乱れ", "胸の腫れ"],
      breathing: 70, compression: 83, bleeding: 16, elapsed: 20, base: 2200, gain: 4500, earlyGain: 2900, decay: 15,
    },
    {
      id: "torso", severity: "critical", name: "胸腹部・臓器の負傷例", weight: 16,
      sites: ["胸部と腹部", "上腹部", "下腹部", "脇腹"], symptoms: ["息苦しさ", "圧痛", "ふらつき", "皮下出血", "冷や汗"],
      breathing: 42, compression: 32, bleeding: 65, elapsed: 18, base: 1500, gain: 2700, earlyGain: 1200, decay: 18,
      surgeryGain: 6500, surgeryChance: 4, needsBlood: true,
    },
    {
      id: "limb-bleeding", severity: "critical", name: "上肢の切断と急速な出血", weight: 16,
      sites: ["右上腕", "左上腕", "右前腕", "左前腕"], keySign: "上肢切断・急速な出血", symptoms: ["強い痛み", "ふらつき", "冷や汗", "反応の低下"],
      breathing: 22, compression: 0, bleeding: 92, elapsed: 12, base: 2900, gain: 5000, earlyGain: 2100, decay: 17,
      surgeryGain: 5200, surgeryChance: 1, needsStabilization: true, needsBlood: true,
    },
    {
      id: "head", severity: "critical", name: "頭部の負傷例", weight: 8,
      sites: ["額", "側頭部", "後頭部"], symptoms: ["頭痛", "めまい", "吐き気", "反応の鈍さ", "腫れ"],
      breathing: 34, compression: 0, bleeding: 40, elapsed: 25, base: 2600, gain: 5800, earlyGain: 1600, decay: 14,
    },
    {
      id: "chest-delay", severity: "serious", name: "胸部負傷・呼吸が保たれている例", weight: 38,
      sites: ["前胸部", "側胸部", "胸部と背中"], symptoms: ["呼吸時の痛み", "浅い呼吸", "胸部の皮下出血", "圧痛"],
      breathing: 29, compression: 34, bleeding: 18, elapsed: 19, base: 4450, gain: 4750, earlyGain: 0, decay: 14,
    },
    {
      id: "abdomen-delay", severity: "serious", name: "腹部負傷・内出血の疑い", weight: 34,
      sites: ["上腹部", "下腹部", "脇腹"], symptoms: ["腹部の痛み", "顔色不良", "圧痛", "ふらつき"],
      breathing: 17, compression: 14, bleeding: 56, elapsed: 22, base: 4100, gain: 5200, earlyGain: 0, decay: 15, needsBlood: true,
    },
    {
      id: "limb-delay", severity: "serious", name: "四肢の重い圧挫", weight: 30,
      sites: ["上腕", "膝とすね", "太もも", "両脚"], symptoms: ["圧迫痕", "強い腫れ", "しびれ", "ふらつき"],
      breathing: 14, compression: 0, bleeding: 36, elapsed: 20, base: 3850, gain: 4450, earlyGain: 1050, decay: 15,
    },
    {
      id: "minor", severity: "minor", observation: true, name: "搬入に混在した軽症例",
      sites: ["頬", "手の甲", "前腕", "膝", "すね"], symptoms: ["擦り傷", "浅い切り傷", "軽い腫れ", "局所の痛み"],
      breathing: 0, compression: 0, bleeding: 7, elapsed: 20, base: 9900, gain: 0, earlyGain: 0, decay: 0,
    },
    {
      id: "support", severity: "critical", name: "複合した負傷の合成例", weight: 18,
      sites: ["頭部と胸部", "胸部と四肢", "腹部と四肢"], symptoms: ["反応の低下", "複数の傷", "変形", "不規則な呼吸", "皮下出血"],
      breathing: 80, compression: 55, bleeding: 82, elapsed: 22, base: 0, gain: 0, earlyGain: 0, decay: 0,
    },
    {
      id: "seizure-ongoing", type: "medical", count: 1, name: "発作が続いている例", keySign: "発作が続く",
      symptoms: ["てんかんの既往", "反応の低下", "呼吸の乱れ"],
      breathing: 50, instability: 88, elapsed: 10, base: 2600, gain: 4200, earlyGain: 2600, observeGain: 900, decay: 19,
    },
    {
      id: "glucose-recurring", type: "medical", count: 1, name: "低血糖疑い・再悪化する例", keySign: "低血糖の疑い",
      symptoms: ["食事がとれていない", "糖尿病の治療中", "反応の低下"],
      instability: 83, elapsed: 16, base: 3400, gain: 3650, earlyGain: 3100, observeGain: 1200, decay: 17,
    },
    {
      id: "medical-breathing", type: "medical", count: 5, name: "内科系の呼吸の急変",
      symptoms: ["息苦しさ", "咳", "呼吸の乱れ", "治療中の疾患あり"],
      breathing: 55, instability: 61, elapsed: 22, base: 3900, gain: 4400, earlyGain: 1500, observeGain: 750, decay: 16,
    },
    {
      id: "glucose-brief", type: "medical", count: 2, name: "低血糖疑い・初動で改善しうる例", keySign: "低血糖の疑い",
      symptoms: ["食事がとれていない", "糖尿病の治療中", "冷や汗", "反応の鈍さ"],
      instability: 70, elapsed: 12, base: 4800, gain: 3100, earlyGain: 3300, observeGain: 1150, responseThreshold: 2000, decay: 15,
    },
    {
      id: "seizure-recovered", type: "medical", count: 1, name: "発作後に回復傾向の例", keySign: "搬入前に発作",
      symptoms: ["てんかんの既往", "反応が戻りつつある", "疲労感"],
      instability: 38, elapsed: 19, base: 7800, observeGain: 1400, decay: 12,
    },
  ];

  function validateSeed(value) {
    if (!Number.isInteger(value) || value < 0 || value > maxSeed) {
      throw new TypeError(`乱数シードには0〜${maxSeed}の整数を指定してください。`);
    }
    return value;
  }

  function randomInteger(initialState) {
    let state = initialState >>> 0;
    return (length) => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return Math.floor(state / 0x100000000 * length);
    };
  }

  function sampleProfileCounts(profiles, count, pick) {
    const weightedIds = profiles.flatMap(({ id, weight }) => Array(weight).fill(id));
    const counts = new Map(profiles.map(({ id }) => [id, 0]));
    for (let index = 0; index < count; index += 1) {
      const id = weightedIds[pick(weightedIds.length)];
      counts.set(id, counts.get(id) + 1);
    }
    return counts;
  }

  function generatePatients(seedValue = seed, criticalShare = defaults.criticalShare) {
    // Separate streams keep profile counts, individual symptoms, and the shuffle reproducible.
    const choose = randomInteger(validateSeed(seedValue) ^ 0x9e3779b9);
    const pickProfile = randomInteger(seedValue ^ 0x85ebca6b);
    const order = randomInteger(seedValue);
    const criticalCount = Math.round(population * criticalShare / 100);
    const minorCount = Math.min(10, population - criticalCount);
    const medical = cohorts.filter(({ type }) => type === "medical");
    const medicalCount = medical.reduce((sum, { count }) => sum + count, 0);
    const medicalCritical = Math.round(medicalCount * criticalCount / (population - minorCount));
    const traumaCritical = criticalCount - medicalCritical;
    const traumaSerious = population - minorCount - medicalCount - traumaCritical;
    const counts = new Map([
      ...sampleProfileCounts(cohorts.filter(({ severity }) => severity === "critical"), traumaCritical, pickProfile),
      ...sampleProfileCounts(cohorts.filter(({ severity }) => severity === "serious"), traumaSerious, pickProfile),
      ["minor", minorCount],
    ]);
    const varySignal = (center) => center ? Math.max(0, Math.min(100, center - 12 + choose(25))) : 0;
    const varyEffect = (center, radius) => center ? Math.max(0, Math.min(scale, center - radius + choose(radius * 2 + 1))) : 0;
    let medicalIndex = 0;
    const patients = cohorts.flatMap((cohort) => {
      const used = new Set();
      const type = cohort.type ?? (cohort.observation ? "minor" : "trauma");
      return Array.from({ length: cohort.count ?? counts.get(cohort.id) }, () => {
        let site, symptoms, breathing, compression, bleeding, instability, elapsed, signature;
        do {
          site = cohort.sites ? cohort.sites[choose(cohort.sites.length)] : "";
          const first = choose(cohort.symptoms.length);
          const second = (first + 1 + choose(cohort.symptoms.length - 1)) % cohort.symptoms.length;
          symptoms = [first, second].sort((a, b) => a - b).map((index) => cohort.symptoms[index]);
          if (cohort.keySign) symptoms.unshift(cohort.keySign);
          breathing = varySignal(cohort.breathing);
          compression = varySignal(cohort.compression);
          bleeding = varySignal(cohort.bleeding);
          instability = varySignal(cohort.instability);
          elapsed = Math.max(1, cohort.elapsed - 12 + choose(25));
          signature = [site, ...symptoms, breathing, compression, bleeding, instability, elapsed].join("/");
        } while (used.has(signature));
        used.add(signature);

        const decay = cohort.decay ? Math.max(1, cohort.decay - 5 + choose(11)) : 0;
        const surgeryGain = cohort.surgeryChance && choose(4) < cohort.surgeryChance ? varyEffect(cohort.surgeryGain, 650) : 0;
        return {
          cohort: cohort.id, type, severity: cohort.severity ?? (medicalIndex++ < medicalCritical ? "critical" : "serious"),
          site, symptoms, breathing, compression, bleeding, instability, elapsed, decay,
          base: varyEffect(cohort.base, 400), gain: varyEffect(cohort.gain, 1000), earlyGain: varyEffect(cohort.earlyGain, 450),
          observeGain: varyEffect(cohort.observeGain, 200), responseThreshold: cohort.responseThreshold,
          surgeryGain, needsStabilization: Boolean(cohort.needsStabilization),
          bloodAt: cohort.needsBlood ? (surgeryGain ? "surgery" : "stabilize") : null,
        };
      });
    });
    for (let end = patients.length - 1; end > 0; end -= 1) {
      const index = order(end + 1);
      [patients[end], patients[index]] = [patients[index], patients[end]];
    }
    let next = 0;
    return arrivals.flatMap(({ time, count }) => Array.from({ length: count }, () => {
      const patient = patients[next++];
      return { ...patient, id: `S${String(next).padStart(3, "0")}`, arrival: time, elapsed: patient.elapsed + time };
    }));
  }

  function validateValue(field, value) {
    if (!Number.isInteger(value) || value < field.low || value > field.high) {
      throw new TypeError(`${field.title}には${field.low}〜${field.high}の整数を入力してください。`);
    }
    if ((value - field.low) % (field.step ?? 1)) {
      throw new TypeError(`${field.title}は${field.step}刻みで入力してください。`);
    }
    return value;
  }

  function validateSettings(settings) {
    return Object.fromEntries(fields.map((field) => [field.id, validateValue(field, settings?.[field.id])]));
  }

  function exportLedger(settings, recordedOn, seedValue = seed) {
    const values = validateSettings(settings);
    validateSeed(seedValue);
    const estimates = fields.map((field) => ({
      id: field.estimate, kind: "estimate", author: "デモ入力", recorded_on: recordedOn,
      statement: field.title, basis: field.basis, low: field.low, typical: values[field.id], high: field.high, unit: field.unit,
    }));
    const fieldsByEstimate = new Set(estimates.map(({ id }) => id));
    for (const [id, values] of Object.entries(ledger.estimates)) {
      if (fieldsByEstimate.has(id)) continue;
      estimates.push({ id, kind: "estimate", author: "デモ入力", recorded_on: recordedOn, statement: id, ...values });
    }
    const lines = [...ledger.rules, ...estimates].map((entry) => Object.entries(entry).map(([key, value], index) => {
      return `${index ? "    " : "  - "}${key}: ${JSON.stringify(value)}`;
    }).join("\n"));
    return `# 20人体制の災害救急訓練。症例と受付順の乱数シード ${seedValue}\nentries:\n${lines.join("\n")}\n`;
  }

  return { horizon, duration, initialDuration, seed, maxSeed, scale, phases, staffing, intakeTypes, fields, operationalFields, defaults, cohorts, dispositions, arrivals, generatePatients, validateSeed, validateValue, validateSettings, exportLedger };
});
