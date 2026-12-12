const algorithms: Record<string, string> = {
  random_forest: 'ランダムフォレスト',
  gradient_boosting: '勾配ブースティング',
  svm: 'サポートベクターマシン（SVM）',
  logistic_regression: 'ロジスティック回帰',
  linear_regression: '線形回帰',
  isolation_forest: '孤立フォレスト',
  one_class_svm: '一クラス SVM',
  local_outlier_factor: '局所外れ値因子（LOF）',
  kmeans: 'K 平均法',
  dbscan: 'DBSCAN',
  auto: '自動選択',
  none: '候補なし',
};

const taskNames: Record<string, string> = {
  classification: '分類', categorical: '分類', regression: '回帰', prediction: '回帰',
  anomaly_detection: '異常検知', clustering: 'クラスタリング',
  recommendation: '推薦', noise_reduction: 'ノイズ除去', unknown: '未判定',
};

const metricNames: Record<string, string> = {
  accuracy: '正解率', balanced_accuracy: '均衡正解率', precision: '適合率', recall: '再現率', f1: 'F1 スコア',
  confidence_mean: '平均予測確信度', mae: '平均絶対誤差（MAE）', rmse: '二乗平均平方根誤差（RMSE）', r2: '決定係数（R²）',
  confusion_matrix: '混同行列', residual_mean: '残差の平均', residual_std: '残差の標準偏差',
  train_count: '学習行数', test_count: '評価行数', unused_count: '未使用行数',
  anomaly_count: '異常件数', anomaly_rate: '異常率', score_mean: '平均異常度', score_p90: '異常度の90パーセンタイル',
  threshold: '判定しきい値', algorithm: 'アルゴリズム', cluster_count: 'クラスタ数', noise_count: 'ノイズ点数',
  noise_ratio: 'ノイズの割合', small_cluster_count: '小規模クラスタ数', silhouette_score: 'シルエット係数',
  user_count: 'ユーザー数', item_count: '項目数', recommendation_count: '推薦件数', coverage: '推薦対象の網羅率',
  top_k: '上位の件数', noise_candidate_count: 'ノイズ候補数', retained_count: '残った行数', apply_mode: '適用方法',
  workflow_id: '実行 ID', use_case: '分析方法', feature_columns: '説明変数', label_column: '目的列', row_count: '行数',
  task_type: 'タスクの種類', split_mode: '分割方法', source_kind: 'データの出所', source_job_id: '前処理の実行 ID',
  train_size: '学習データの大きさ', test_size: '評価データの大きさ', random_state: '乱数シード', shuffle: 'シャッフル',
  user_column: 'ユーザー列', item_column: '項目列', rating_column: '評価列',
};

const outputColumns: Record<string, string> = {
  _row_id: '行 ID', _split_role: 'データの用途', _predicted_class: '予測クラス', _prediction_confidence: '予測確信度',
  _is_correct: '正誤', _error_flag: '要確認', _predicted_value: '予測値', _actual_value: '実測値', _residual: '残差',
  _absolute_error: '絶対誤差', _anomaly_score: '異常度', _is_anomaly: '異常判定', _anomaly_rank: '異常度の順位',
  _anomaly_reason: '異常判定の理由', _cluster_id: 'クラスタ ID', _cluster_size: 'クラスタの行数',
  _distance_to_centroid: 'クラスタ中心までの距離', _is_noise: 'ノイズ判定', _is_small_cluster: '小規模クラスタ',
  _is_island: '孤立点', _is_outlier: '外れ値', _nearest_major_class: '近い主要クラス', _review_priority: '確認優先度',
  _nano_decision: '判定の概要', _nano_reason: '判定理由', _nano_recommended_action: '推奨対応',
  recommended_item_id: '推薦項目の ID', _recommendation_reason: '推薦理由', _recommendation_score: '推薦スコア',
  _rank: '順位', _rating: '評価値',
  _is_noise_candidate: 'ノイズ候補', _noise_reason: 'ノイズの理由', _noise_score: 'ノイズスコア',
  _proposed_action: '推奨操作', _applied_action: '適用した操作',
};

const outputValues: Record<string, Record<string, string>> = {
  _split_role: { train: '学習用', test: '評価用', unused: '未使用' },
  _anomaly_reason: { score_above_threshold: '異常度がしきい値を超過', within_normal_range: '正常範囲内' },
  _nano_decision: { likely_outlier: '外れ値の可能性', merge_with_nearest_cluster: '最も近いクラスタへの統合候補', review_manually: '目視で確認' },
  _nano_recommended_action: { review_manually: '目視で確認' },
  _recommendation_reason: { popularity_baseline: '人気順を基準に推薦' },
  _noise_reason: { outlier_candidate: '外れ値候補', stable: '異常の兆候なし', high_missing_rate: '欠損が多い', duplicate_row: '重複行' },
  _proposed_action: { drop: '除外', drop_row: '行を除外', keep: '保持', review: '要確認' },
  _applied_action: { keep: '保持', keep_after_auto_drop: 'ノイズ除去後に保持' },
};

const conditions: Record<string, string> = {
  no_target: '目的列を選んでください', high: '高', medium: '中', low: '低',
  none: 'なし', weak: '弱い', strong: '強い', unknown: '判定できず',
  not_useful: '効果は限定的', unclear: '判断保留', promising: '見込みあり',
  try_more: '追加検証が必要', usable_signal: '予測に使える傾向あり', needs_better_features: '説明変数の見直しが必要',
  needs_better_target: '目的列の見直しが必要', not_enough_data: 'データ不足',
  run_workflow: 'モデル学習へ進む', adjust_features: '説明変数を見直す', change_target: '目的列を見直す',
  collect_more_data: 'データを追加する', inspect_data_quality: 'データの品質を確認する', use_baseline: '基準を使う',
  target_configuration: '目的列の設定', row_count: '行数', train_test_gap: '学習成績と評価成績の差',
  baseline_gap: '基準との成績差', feature_quality: '説明変数の質',
  label_column_missing: '目的列が未指定', empty_target: '目的列に有効な値がない', single_class_target: '目的列のクラスが1種類',
  minority_class_too_small: '少数クラスの件数が少ない', class_imbalance: 'クラスごとの件数に偏りがある',
  non_numeric_target: '目的列に数値がない', near_constant_target: '目的列の値がほぼ一定', high_target_missing_rate: '目的列に欠損が多い',
  likely_identifier_features: '説明変数に ID とみられる列がある', high_missing_rate_features: '説明変数に欠損の多い列がある',
  low_variance_features: '説明変数に値の変化が少ない列がある', not_enough_rows: '行数が少ない',
  all_models_failed: 'すべての候補モデルで評価できなかった', no_model_beats_baseline: '基準を上回る候補モデルがない',
  overfit_risk: '過学習の可能性', collect_more_rows: '行を追加する', try_balanced_class_weight: 'クラスの重みを調整する',
  exclude_risky_columns: '注意が必要な列を除外する', try_regularized_model: '正則化のあるモデルを試す',
  inspect_features: '説明変数を点検する', inspect_clusters: 'クラスタ別の成績を確認する', inspect_outliers: '外れ値を確認する',
};

export function algorithmLabel(code: string | null | undefined): string {
  if (!code) return '—';
  return Object.hasOwn(algorithms, code) ? algorithms[code] : code;
}

export function taskLabel(code: string): string {
  return Object.hasOwn(taskNames, code) ? taskNames[code] : '未判定';
}

export function explorationLabel(code: string): string {
  return Object.hasOwn(conditions, code) ? conditions[code] : '判定できず';
}

export function metricLabel(key: string): string {
  if (Object.hasOwn(metricNames, key)) return metricNames[key];
  const part = /^(baseline|train|test)_(.+)$/.exec(key);
  if (!part || !Object.hasOwn(metricNames, part[2])) return key;
  const prefix = part[1] === 'baseline' ? '基準の' : part[1] === 'train' ? '学習時の' : '評価時の';
  return prefix + metricNames[part[2]];
}

export function metricValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  switch (key) {
    case 'algorithm': return algorithmLabel(value);
    case 'use_case':
    case 'task_type': return taskLabel(value);
    case 'source_kind': return value === 'prepare_job' ? '前処理済みの表' : 'シートの表';
    case 'split_mode': return value === 'count' ? '件数で分割' : '割合で分割';
    case 'apply_mode': return value === 'auto' ? '自動で除外' : '候補を確認';
    default: return value;
  }
}

export function outputColumnLabel(key: string): string {
  if (key.startsWith('norm_')) return `正規化（${key.slice(5)}）`;
  return Object.hasOwn(outputColumns, key) ? outputColumns[key] : key;
}

export function outputCellLabel(key: string, value: unknown): unknown {
  if (key === '_is_correct' && typeof value === 'boolean') return value ? '正解' : '不正解';
  if (Object.hasOwn(outputColumns, key) && typeof value === 'boolean') return value ? 'はい' : 'いいえ';
  if (typeof value !== 'string') return value;
  if (key === '_cluster_id') {
    if (value === 'noise') return 'ノイズ';
    if (value === 'unknown') return '不明';
    const cluster = /^cluster_(\d+)$/.exec(value);
    return cluster ? `クラスタ ${cluster[1]}` : value;
  }
  const labels = Object.hasOwn(outputValues, key) ? outputValues[key] : undefined;
  return labels && Object.hasOwn(labels, value) ? labels[value] : value;
}
