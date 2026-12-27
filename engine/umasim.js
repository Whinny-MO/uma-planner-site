/*
 * umasim.js — 1人走行のレース計算エンジン（獲得バ身の試算用）
 *
 * 他のウマ娘がいない状態で1人だけ走らせ、スキルあり／なしのゴール到達時間の差をバ身（1バ身=2.5m）に換算する。
 * 終盤のスパートは、実ゲームの抽選方式（速度と開始位置の候補を予測タイム順に並べ、賢さに依存する確率で順に受諾する）を、
 * 候補ごとの走行結果を確率で重み付けする決定論の期待値で近似する（候補の構築は実ゲームの再構築コード GlobalSim の retail_spurt 準拠）。
 * 終盤途中で回復したときの再抽選は扱わない。
 * 計算式はコミュニティで解析・公開されているレース仕様をもとにした近似で、次の要素は扱わない：
 *   位置取り・ポジションキープ・掛かり・ブロック・追い比べ・賢さによる速度の揺らぎ・コースの補正ステータス。
 * 順位や他のウマ娘との距離が条件のスキルは「条件を満たした」とみなして計算する。
 *
 * ブラウザでは window.UmaSim、Node では module.exports で使う。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.UmaSim = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const STYLE_IDX = { 逃げ: 0, 先行: 1, 差し: 2, 追込: 3 };
  const STRAT_SPEED = [[1.0, 0.98, 0.962], [0.978, 0.991, 0.975], [0.938, 0.998, 0.994], [0.931, 1.0, 1.0]];
  const STRAT_ACCEL = [[1.0, 1.0, 0.996], [0.985, 1.0, 0.996], [0.975, 1.0, 1.0], [0.945, 1.0, 0.997]];
  // 効果の対象：rangeType 1 が自分。それ以外は他のウマ娘（デバフ）や特定の相手にかかる
  const selfEff = (e) => e.rangeType == null || e.rangeType === 1;
  const STRAT_HP = [0.95, 0.89, 1.0, 0.995];
  const DIST_SPEED = { S: 1.05, A: 1.0, B: 0.9, C: 0.8, D: 0.6, E: 0.4, F: 0.2, G: 0.1 };
  const DIST_ACCEL = { S: 1.0, A: 1.0, B: 1.0, C: 1.0, D: 1.0, E: 0.6, F: 0.5, G: 0.4 };
  const SURF_ACCEL = { S: 1.05, A: 1.0, B: 0.9, C: 0.8, D: 0.7, E: 0.5, F: 0.3, G: 0.1 };
  const MOOD = { 絶好調: 1.04, 好調: 1.02, 普通: 1.0, 不調: 0.98, 絶不調: 0.96 };
  // バ場状態によるステータス補正 [スピード, パワー] と、スタミナ消費の係数
  const GROUND_MOD = {
    芝: { 良: [0, 0, 1.0], 稍重: [0, -50, 1.0], 重: [0, -50, 1.02], 不良: [-50, -50, 1.02] },
    ダート: { 良: [0, -100, 1.0], 稍重: [0, -50, 1.0], 重: [0, -100, 1.01], 不良: [-50, -100, 1.02] },
  };
  const DECEL = [-1.2, -0.8, -1.0, -1.0];
  const DT = 1 / 15;
  const BASHIN_M = 2.5;

  const DIST_CODE = { 短: 1, マイル: 2, 中: 3, 長: 4 };
  const SURF_CODE = { 芝: 1, ダート: 2 };
  const ROT_CODE = { 右: 1, 左: 2 };
  const GROUND_CODE = { 良: 1, 稍重: 2, 重: 3, 不良: 4 };
  const WEATHER_CODE = { 晴: 1, 曇: 2, 雨: 3, 雪: 4 };
  const SEASON_CODE = { 春: 1, 夏: 2, 秋: 3, 冬: 4 };
  const MOTIVATION = { 絶不調: 1, 不調: 2, 普通: 3, 好調: 4, 絶好調: 5 };
  const STYLE_NAMES = ["逃げ", "先行", "差し", "追込"];
  // 掛かり：発動率（賢さ）と、3秒ごと55%で解除・最大12秒の持続の期待値
  // 位置取りの目安：脚質の並び（逃げ→先行→差し→追込）で、自分が何番手あたりにいるかを幅で持つ
  const TRACK_ID = { "111": 10101, "112": 10201, "113": 10103, "114": 10104, "115": 10105, "116": 10202, "117": 10203 };
  const DEFAULT_OTHERS = { 逃げ: 2, 先行: 3, 差し: 2, 追込: 1 };
  // リード確保（区間11〜15）：KuromiAK「Race Mechanics」記載の係数。1回あたりの消費は 20 × 脚質係数 × 距離係数 で、
  // 同資料に式が公開されていることを2026-12-27の比較調査で確認した。設定 secureLeadBase の初期値はこの20
  const SL_STYLE_HP = [1.0, 0.8, 0.8, 0];
  const slDistCoef = (D) => (D < 1401 ? 0.3 : D < 1801 ? 0.3 : D < 2101 ? 0.5 : D < 2201 ? 0.8 : D < 2401 ? 1.0 : D < 2601 ? 1.1 : 1.2);
  // スタミナ勝負：基礎スタミナ＋スキル補正が1200を超え、最高スパート速度に到達すると、以後ゴールまで目標速度にバフが乗る（同資料）。
  // 距離係数は資料間で差がある（転載表は2601m未満1.2／以上1.5）。ここでは公開実装 mee1080/umasim の値（未満1.5／以上1.8）を採用した。
  // ランダム係数は詳細が非公開で、mee1080 も「詳細不明のため無視」としており、本エンジンでも掛けない（=1として扱う）
  const slbDistCoef = (D) => (D < 2101 ? 0 : D < 2201 ? 0.5 : D < 2401 ? 1.0 : D < 2601 ? 1.5 : 1.8);
  // 脚色十分：基礎パワー＋スキル補正が1200を超えると、ラストスパート開始時に加速ボーナスを短時間得る（同資料）。
  // 係数表・持続時間の距離補正・活動係数は mee1080/umasim の実装値。活動係数は掛かり0.8、位置取り争い0.98、それ以外1.0
  const CP_ACCEL_COEF = [[1.0, 1.0, 1.0, 1.0], [0.7, 0.8, 0.9, 0.9], [0.75, 0.7, 0.875, 1.0], [0.7, 0.75, 0.86, 0.9]]; // [脚質][短・マイル・中・長]
  const CP_TIME_COEF = { 短: 0.45, マイル: 1.0, 中: 0.875, 長: 0.8 }; // 持続時間（基礎3秒）への距離区分ごとの倍率
  // 2秒ごとに20%で発動、発動後は2秒＋待ち1秒のあいだ判定なし → 判定1回あたりの期待発動数
  const SL_PER_CHECK = 0.2 / (1 + 0.2 * 1.5);
  // 持久力温存：完走に要る体力の1.035〜1.04倍を残そうとする（同資料）。中央値を使う
  const CONSERVE_TARGET = 1.0375;
  function positionModel(style, field) {
    const others = (field && (field.counts || field.defaultCounts)) || DEFAULT_OTHERS;
    const order = ["逃げ", "先行", "差し", "追込"];
    const me = order[style];
    let ahead = 0;
    for (let i = 0; i < style; i++) ahead += others[order[i]] || 0;
    const same = others[me] || 0;
    const N = 1 + order.reduce((a, k) => a + (others[k] || 0), 0);
    // 差し・追込は後方で入り混じる（追込が差しより前、差しが最後方になることも多い）ので、先行より後ろの全体を範囲にする
    if (style >= 2) {
      const backLo = 1 + (others["逃げ"] || 0) + (others["先行"] || 0);
      return { N, lo: Math.min(ahead + 1, backLo), hi: N, assumed: !(field && field.counts) };
    }
    return { N, lo: ahead + 1, hi: ahead + 1 + same, assumed: !(field && field.counts) };
  }
  // 順位や前後の状況が条件のものの成立確率（目安）。分からないものは null
  const OVERTAKE_P = [0.2, 0.5, 0.8, 0.8], DOWN_P = [0.5, 0.4, 0.2, 0.1];
  const GAP_TOP = [[0, 3], [3, 10], [8, 20], [15, 30]];
  // 前方脚質（逃げ・先行）は、脚質どおりに走ったときの順位の範囲の先頭（前目につけたとき）で満たせる条件だけ成立扱いにする（options.frontStrict）。
  // 前目につけると満たせない「中団・後方にいるとき」系の条件を、狙って満たせる扱いにしないため
  function posRange(ctx) {
    const { N, lo, hi } = ctx.pos;
    // 逃げは1〜2番手（ハナ争いで2番手に控えることもあるため）、先行は範囲の先頭だけ
    if (ctx.opts.posMode === "style" && ctx.opts.frontStrict && ctx.style <= 1) return { N, lo, hi: ctx.style === 0 ? Math.min(hi, lo + 1) : lo };
    return { N, lo, hi };
  }
  function positionProb(ctx, key, sign, v) {
    const { N, lo, hi } = posRange(ctx);
    const share = (test) => { let n = 0; for (let o = lo; o <= hi; o++) if (test(o)) n++; return n / (hi - lo + 1); };
    const st = ctx.style;
    switch (key) {
      case "order": return share((o) => cmp(o, sign, v));
      case "order_rate": return share((o) => cmp((o / N) * 100, sign, v));
      case "order_rate_in20_continue": return share((o) => (o / N) * 100 <= 20);
      case "order_rate_in40_continue": return share((o) => (o / N) * 100 <= 40);
      case "order_rate_in50_continue": return share((o) => (o / N) * 100 <= 50);
      case "order_rate_in80_continue": return share((o) => (o / N) * 100 <= 80);
      case "order_rate_out40_continue": return share((o) => (o / N) * 100 > 40);
      case "distance_diff_top": case "distance_diff_top_float": {
        const [a, b0] = GAP_TOP[st]; const b = ctx.opts.posMode === "style" && ctx.opts.frontStrict && st <= 1 ? a : b0; let n = 0; for (let g = a; g <= b; g++) if (cmp(g, sign, v)) n++; return n / (b - a + 1);
      }
      // 追い抜き・競り合い・ブロックなど、相手次第の条件：U-tools と同じく「起きる前提」で見る（options.sitAssume、初期値 true）
      case "is_overtake": case "overtake_target_time": case "changeOrderUp": case "change_order_up_end_after": case "change_order_up_middle": case "change_order_up_finalcorner_after":
      case "changeOrderDown": case "bashin_diff_infront": case "bashin_diff_behind": case "near_count": case "blocked_front": case "blocked_side_continuetime":
      case "blocked_front_continuetime": case "is_surrounded": case "infront_near_lane_time": case "behind_near_lane_time": case "is_behind_in": case "visiblehorse": case "near_infront_count":
        if (ctx.opts.sitAssume !== false) return 1;
    }
    switch (key) {
      case "is_overtake": case "overtake_target_time": case "changeOrderUp":
      case "change_order_up_end_after": case "change_order_up_middle": case "change_order_up_finalcorner_after":
        return OVERTAKE_P[st];
      case "changeOrderDown": return DOWN_P[st];
      case "bashin_diff_infront": case "bashin_diff_behind": return 0.7;
      case "near_count": return v <= 1 ? 0.7 : v === 2 ? 0.5 : 0.3;
      case "blocked_front": case "blocked_side_continuetime": case "blocked_front_continuetime": case "is_surrounded": return 0.3;
      case "infront_near_lane_time": case "behind_near_lane_time": case "is_behind_in": case "visiblehorse": case "near_infront_count": return 0.5;
      default: return null;
    }
  }
  // 順位・先頭との差の条件は、脚質どおりに走って届く範囲にあれば「狙って満たせる」として成立扱いにする（options.posMode = "style"）。
  // 届かない条件（差しで1番手など）は不成立のまま。追い抜き・ブロックなど相手次第の条件は成立率のまま
  const STYLE_KEYS = /^(order|order_rate|distance_diff_top)/;
  // 追い抜き・競り合い・ブロックなど、いつ起きるか分からない条件：発動位置は範囲内のどこか（ランダム）として扱う（U-tools と同じ）
  const SITU_TIMING = new Set(["is_overtake", "overtake_target_time", "changeOrderUp", "changeOrderDown", "change_order_up_end_after", "change_order_up_middle",
    "change_order_up_finalcorner_after", "bashin_diff_infront", "bashin_diff_behind", "near_count", "blocked_front", "blocked_side_continuetime",
    "blocked_front_continuetime", "is_surrounded", "infront_near_lane_time", "behind_near_lane_time", "is_behind_in", "visiblehorse", "near_infront_count"]);
  function styleFit(ctx, key, pp) {
    if (pp == null || ctx.opts.posMode !== "style" || !STYLE_KEYS.test(key)) return pp;
    return pp > 0 ? 1 : 0;
  }
  // 賢さ1200超えのスキル強化（5周年）：固有・金・進化の「目標速度アップ」「前に出る（減速あり）」効果が賢さに応じて上がる。
  // 式と倍率表は mee1080/umasim の実装（race/data/constants.kt の calcBaseWisdomSkillBuff と styleWisdomSkillBuffData、
  // race/calc2/RaceState.kt の InvokedSkill）に合わせた。基礎値は賢さの区間ごとに刻みで増える折れ線で、
  // それに脚質×フェーズ（発動した瞬間のフェーズ）別の倍率を掛ける。
  // 基礎値の計算に使う賢さは、表示値（1200超えの半減前）にやる気補正を掛け、パッシブの賢さ上昇を加えた値（mee1080 の calcWisdom）。
  const WIT_BOOST_FACTOR = [
    [0.26, 0.23, 0.19, 0.16], // 逃げ：フェーズ0〜3
    [0.21, 0.21, 0.21, 0.21], // 先行
    [0.19, 0.18, 0.23, 0.24], // 差し
    [0.15, 0.17, 0.25, 0.27], // 追込
  ];
  // mee1080 の Kotlin 実装は整数割り算で刻みを作る（20刻み、最後の区間だけ100刻み）。Math.floor で同じ刻みに揃える
  const calcBaseWisdomSkillBuff = (wisdom) => {
    let result = 0;
    if (wisdom <= 1220) return result;
    result += Math.floor((Math.min(wisdom, 1401) - 1201) / 20) * 0.02;
    if (wisdom <= 1420) return result;
    result += Math.floor((Math.min(wisdom, 1601) - 1401) / 20) * 0.06;
    if (wisdom <= 1620) return result;
    result += Math.floor((Math.min(wisdom, 2001) - 1601) / 20) * 0.01;
    if (wisdom <= 2100) return result;
    result += Math.floor((Math.min(wisdom, 3101) - 2001) / 100) * 0.01;
    return result;
  };
  const witSkillBoost = (wit, style, phase) => calcBaseWisdomSkillBuff(wit) * WIT_BOOST_FACTOR[style][phase];
  // mee1080 のレアリティ名（unique / evo / rare）との対応：evo は本エンジンの special、rare は gold。
  // 継承固有は mee1080 では unique として扱われるため inherited も含める
  const WIT_BOOST_RARITY = new Set(["unique", "gold", "special", "inherited"]);
  const rushedChance = (wit) => Math.min(1, Math.pow(6.5 / Math.log10(0.1 * wit + 1), 2) / 100);
  const RUSHED_EXPECTED_SEC = 3 * 0.55 + 6 * 0.45 * 0.55 + 9 * 0.45 * 0.45 * 0.55 + 12 * 0.45 * 0.45 * 0.45;

  const distCat = (d) => (d <= 1400 ? "短" : d <= 1800 ? "マイル" : d <= 2400 ? "中" : "長");
  const cmp = (a, sign, b) => {
    switch (sign) {
      case "==": return a == b;
      case "!=": return a != b;
      case ">=": return a >= b;
      case "<=": return a <= b;
      case ">": return a > b;
      case "<": return a < b;
      default: return true;
    }
  };

  /* ---------- 区間（[開始m, 終了m] の配列）の操作 ---------- */
  const norm = (ivs) => ivs.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  function intersect(A, B) {
    const out = [];
    for (const [a1, b1] of A) for (const [a2, b2] of B) {
      const a = Math.max(a1, a2), b = Math.min(b1, b2);
      if (b > a) out.push([a, b]);
    }
    return norm(out);
  }
  function complement(A, D) {
    const out = []; let cur = 0;
    for (const [a, b] of norm(A)) { if (a > cur) out.push([cur, a]); cur = Math.max(cur, b); }
    if (cur < D) out.push([cur, D]);
    return out;
  }
  // [開始, 終了, …] の区間リストから [開始, 終了] だけを取り出す（コーナー番号などを落とす）
  const ivs = (list) => list.map(([a, b]) => [a, b]);
  const totalLen = (A) => A.reduce((s, [a, b]) => s + (b - a), 0);
  function pointAt(A, frac) {
    let r = totalLen(A) * frac;
    for (const [a, b] of A) { if (r <= b - a) return a + r; r -= b - a; }
    return A.length ? A[A.length - 1][1] : 0;
  }

  /* ---------- レース条件の準備 ---------- */
  function buildContext(input) {
    const { course, cond = {}, uma } = input;
    const D = course.dist;
    const style = STYLE_IDX[uma.style] ?? 2;
    const mood = MOOD[uma.mood] ?? 1;
    const gm = (GROUND_MOD[course.surface] || GROUND_MOD["芝"])[cond.ground || "良"] || [0, 0, 1];
    const raw = Object.assign({ spd: 1200, sta: 1000, pow: 1000, gut: 600, wit: 1000 }, uma.stats || {});
    const fix = (v) => { v = v * mood; return v > 1200 ? 1200 + (v - 1200) / 2 : v; };
    const base = { spd: fix(raw.spd), sta: fix(raw.sta), pow: fix(raw.pow), gut: fix(raw.gut), wit: fix(raw.wit) };
    // コースの補正ステータス：指定ステータスの値に応じた倍率（複数ある場合は平均）をスピードに掛ける
    const STAT_KEY = { スピード: "spd", スタミナ: "sta", パワー: "pow", 根性: "gut", 賢さ: "wit" };
    const bonusStats = (course.statBonus || []).map((n) => STAT_KEY[n]).filter(Boolean);
    const step = (v) => (v <= 300 ? 0.05 : v <= 600 ? 0.1 : v <= 900 ? 0.15 : 0.2);
    const courseMod = bonusStats.length ? 1 + bonusStats.reduce((a, k) => a + step(base[k]), 0) / bonusStats.length : 1;
    const stats = {
      spd: Math.max(1, base.spd * courseMod + gm[0]), sta: base.sta, pow: Math.max(1, base.pow + gm[1]),
      gut: base.gut, wit: base.wit,
    };
    const sections = (course.sections || []).map((s) => ({ ...s }));
    const corners = sections.filter((s) => s.kind === "corner").map((s) => [s.start, s.end, s.no]);
    const straights = sections.filter((s) => s.kind === "straight").map((s) => [s.start, s.end]);
    const lastStraight = straights.length ? straights[straights.length - 1] : [D - 300, D];
    const finalCorner = corners.length ? corners[corners.length - 1] : null;
    const phaseIv = [[0, D / 6], [D / 6, (D * 2) / 3], [(D * 2) / 3, (D * 5) / 6], [(D * 5) / 6, D]];
    const ups = (course.slopes || []).filter((s) => s.grade > 0).map((s) => [s.start, s.end, s.grade]);
    const downs = (course.slopes || []).filter((s) => s.grade < 0).map((s) => [s.start, s.end, s.grade]);
    // レース場の番号（スキル条件の track_id）。コースIDの上3桁から引く。地方・海外は番号の振り方が違う（大井 10101、ロンシャン 10201 など）
    const trackId = course.trackId || (course.id ? (TRACK_ID[String(course.id).slice(0, 3)] || 10000 + Math.floor((Number(course.id) % 10000) / 100)) : 0);
    return {
      D, style, stats, courseMod, apt: Object.assign({ dist: "A", surf: "A", style: "A" }, uma.apt || {}),
      field: input.field || null, mood: uma.mood || "絶好調",
      pos: positionModel(style, input.field),
      // 掛かり・下り坂加速は「期待値」で織り込む（options.rushed: "expected" | "none" | "always"）
      // 賢さスキル強化の基礎値に使う賢さ：表示値×やる気補正。パッシブの賢さ上昇は run() で加える（mee1080 の calcWisdom）
      witForBoost: raw.wit * mood,
      witBoostOff: !!(input.options && input.options.witBoost === false),
      opts: Object.assign({ rushed: "expected", downhill: true, witNoise: true, conserveMargin: 0, secureLeadBase: 0, posExtra: null }, input.options || {}),
      // 位置取り争い（逃げのみ）：ほかに逃げがいれば起きる扱い。リード確保：後ろにいるべき脚質がいれば起きうる
      comp: (() => {
        const others = (input.field && (input.field.counts || input.field.defaultCounts)) || DEFAULT_OTHERS;
        const behind = STYLE_NAMES.slice(style + 1).reduce((a, k) => a + (others[k] || 0), 0);
        return { spot: style === 0 && (others["逃げ"] || 0) >= 1, lead: style <= 2 && behind > 0 };
      })(),
      // 全開スパート（仮モデル）：スピードの基礎値（やる気込み・半減前）が2001以上で、オプションを有効にしたときだけ使う
      ft: (() => {
        const o = (input.options && input.options.fullThrottle) || {};
        const on = !!o.enabled && (o.maxGain || 0) > 0 && raw.spd * mood >= 2001;
        return { on, maxGain: o.maxGain || 0, coef: o.coef ?? 0.1 };
      })(),
      hpCoef: gm[2], V0: 20 - (D - 2000) / 1000,
      course, cond, trackId, corners, straights, lastStraight, finalCorner, phaseIv, ups, downs,
      race: {
        distance_type: DIST_CODE[distCat(D)], ground_type: SURF_CODE[course.surface] || 1,
        rotation: ROT_CODE[course.dir] || 0, ground_condition: GROUND_CODE[cond.ground || "良"],
        weather: WEATHER_CODE[cond.weather || "晴"], season: SEASON_CODE[cond.season || "春"],
        running_style: style + 1, track_id: trackId, course_distance: D, is_basis_distance: D % 400 === 0 ? 1 : 0,
      },
    };
  }

  /* ---------- スキルの発動位置 ---------- */
  // 1つの条件グループから、発動しうる区間と「ランダム位置か」を求める。発動不可なら null。
  const BASE_STAT = { base_speed: "spd", base_stamina: "sta", base_power: "pow", base_guts: "gut", base_wiz: "wit" };
  function groupRegion(ctx, group) {
    const { D, phaseIv } = ctx;
    let region = [[0, D]];
    let random = false, allCorner = false;
    let unknown = [];
    let prob = 1;
    let ft = false, dep = false;
    const posKeys = [];
    const lim = (ivs) => { region = intersect(region, norm(ivs)); };
    for (const [key, list] of Object.entries(group)) {
      // 値を持たない補助キー
      if (Array.isArray(list) && !list.length) {
        if (key === "notCorner") lim(complement(ivs(ctx.corners), D));
        // 「最終コーナー以降」は最終コーナーに入ったところから（最終直線だけではない）
        else if (key === "finalCornerOver" && ctx.finalCorner) lim([[ctx.finalCorner[0], D]]);
        // 「最終コーナーではないコーナー」：最終コーナー以外のコーナーの中だけ（直線は含まない）
        else if (key === "notFinalCorner" && ctx.finalCorner) lim(ivs(ctx.corners).filter(([a]) => a < ctx.finalCorner[0]));
        else if (key === "finalStraight") lim([ctx.lastStraight]);
        else if (key === "changeOrderUp" || key === "changeOrderDown") { const pp = positionProb(ctx, key, "==", 1); prob *= pp; posKeys.push(key); random = true; }
        else if (key === "nobodySameRunningStyle") {
          const f = ctx.field && ctx.field.counts;
          if (f) { if ((f[STYLE_NAMES[ctx.style]] || 0) > 0) return null; } else unknown.push(key);
        }
        else if (key === "finalCorner" && ctx.finalCorner) lim([[ctx.finalCorner[0], D]]);
        else if (key === "corner") lim(ivs(ctx.corners));
        // 最終コーナーがないコース（直線コース）：最終コーナー・その後が条件なら発動しない、最終コーナー以外なら制限なし
        else if ((key === "finalCorner" || key === "finalCornerOver") && !ctx.finalCorner) return null;
        else if (key === "notFinalCorner" && !ctx.finalCorner) { /* 制限なし */ }
        else unknown.push(key);
        if (!region.length) return null;
        continue;
      }
      // 順位の条件が上限・下限の2つで書かれている場合は、両方を同時に満たす割合で見る（別々に掛けると低く出る）
      if ((key === "order" || key === "order_rate") && list.length > 1) {
        const { N, lo, hi } = posRange(ctx);
        let n = 0;
        for (let o = lo; o <= hi; o++) if (list.every(({ sign, value }) => cmp(key === "order" ? o : (o / N) * 100, sign, Number(value)))) n++;
        const pp = styleFit(ctx, key, n / (hi - lo + 1));
        if (pp <= 0) return null;
        prob *= pp; posKeys.push(key);
        continue;
      }
      for (const { sign, value } of list) {
        const v = Number(value);
        if (key in ctx.race) { if (!cmp(ctx.race[key], sign, v)) return null; continue; }
        switch (key) {
          case "phase":
            if (sign === "==") lim([phaseIv[v]]);
            else if (sign === ">=") lim([[phaseIv[v][0], D]]);
            else if (sign === "<=") lim([[0, phaseIv[v][1]]]);
            else if (sign === ">") lim([[phaseIv[Math.min(3, v + 1)][0], D]]);
            else if (sign === "<") lim([[0, phaseIv[Math.max(0, v - 1)][1]]]);
            break;
          case "phase_random": lim([phaseIv[v]]); random = true; break;
          case "phase_firsthalf_random": { const [a, b] = phaseIv[v]; lim([[a, (a + b) / 2]]); random = true; break; }
          case "phase_laterhalf_random": { const [a, b] = phaseIv[v]; lim([[(a + b) / 2, b]]); random = true; break; }
          case "phase_firstquarter_random": { const [a, b] = phaseIv[v]; lim([[a, a + (b - a) / 4]]); random = true; break; }
          case "phase_corner_random": lim(intersect(ivs(ctx.corners), [phaseIv[v]])); random = true; break;
          case "phase_straight_random": lim(intersect(ctx.straights, [phaseIv[v]])); random = true; break;
          case "phase_first_half_straight_random": { const [a, b] = phaseIv[v]; lim(intersect(ctx.straights, [[a, (a + b) / 2]])); random = true; break; }
          case "phase_latter_half_straight_random": { const [a, b] = phaseIv[v]; lim(intersect(ctx.straights, [[(a + b) / 2, b]])); random = true; break; }
          case "last_straight_random": lim([ctx.lastStraight]); random = true; break;
          case "phase_firstquarter": { const [a, b] = phaseIv[v]; lim([[a, a + (b - a) / 4]]); break; }
          case "up_slope_random_later_half": lim(intersect(ivs(ctx.ups), [[D / 2, D]])); random = true; break;
          case "corner_random": lim(ivs(ctx.corners.filter((c) => c[2] === v))); random = true; break;
          case "all_corner_random": lim(ivs(ctx.corners)); random = true; allCorner = true; break;
          case "corner":
            if ((sign === "!=" && v === 0) || (sign === ">=" && v >= 1)) lim(ivs(ctx.corners));
            else if (sign === "==" && v === 0) lim(complement(ivs(ctx.corners), D));
            else if (sign === "==") lim(ivs(ctx.corners.filter((c) => c[2] === v)));
            break;
          case "notSpecifiedCorner": lim(complement(ivs(ctx.corners.filter((c) => c[2] === v)), D)); break;
          case "corner_count": if (!cmp(ctx.corners.length, sign, v)) return null; break;
          case "is_dirtgrade": if (cmp(ctx.course.surface === "ダート" ? 1 : 0, sign, v) === false) return null; break;
          case "straight_random": lim(ctx.straights); random = true; break;
          case "is_finalcorner":
            if (!ctx.finalCorner) return null;
            if (v === 1) lim([[ctx.finalCorner[0], D]]); else lim([[0, ctx.finalCorner[0]]]);
            break;
          case "is_finalcorner_random":
            if (!ctx.finalCorner) return null;
            lim([[ctx.finalCorner[0], ctx.finalCorner[1]]]); random = true; break;
          case "is_finalcorner_laterhalf":
            if (!ctx.finalCorner) return null;
            if (v === 1) lim([[(ctx.finalCorner[0] + ctx.finalCorner[1]) / 2, D]]); break;
          case "is_last_straight": case "is_last_straight_onetime":
            if (v === 1) lim([ctx.lastStraight]); break;
          case "run_at_full_speed":
            // 全開スパート中。仮モデルが無効なら発動しない
            if (!ctx.ft.on) return null;
            lim([[phaseIv[2][0], D]]); ft = true; break;
          case "is_lastspurt": case "lastspurt":
            lim([[phaseIv[2][0], D]]); break;
          case "run_at_full_speed_random":
            if (!ctx.ft.on) return null;
            lim([[phaseIv[2][0], D]]); random = true; ft = true; break;
          case "distance_rate":
            if (sign === ">=" || sign === ">") lim([[(D * v) / 100, D]]);
            else if (sign === "<=" || sign === "<") lim([[0, (D * v) / 100]]);
            break;
          case "distance_rate_after_random": lim([[(D * v) / 100, D]]); random = true; break;
          case "remain_distance":
            if (sign === "<=" || sign === "<") lim([[D - v, D]]);
            else if (sign === ">=" || sign === ">") lim([[0, D - v]]);
            else if (sign === "==") lim([[D - v, D - v + 1]]);
            break;
          case "up_slope_random": lim(ivs(ctx.ups)); random = true; break;
          case "down_slope_random": lim(ivs(ctx.downs)); random = true; break;
          case "slope":
            if (v === 1) lim(ivs(ctx.ups));
            else if (v === 2) lim(ivs(ctx.downs));
            else if (v === 0) lim(complement(ivs([...ctx.ups, ...ctx.downs]), D));
            break;
          case "accumulatetime":
            if (sign === ">=" || sign === ">") lim([[v * ctx.V0 * 0.9, D]]);
            break;
          case "base_speed": case "base_stamina": case "base_power": case "base_guts": case "base_wiz":
            if (!cmp(ctx.stats[BASE_STAT[key]], sign, v)) return null; break;
          case "always": break;
          case "phase_firsthalf": { const [a, b] = phaseIv[v]; lim([[a, (a + b) / 2]]); break; }
          case "phase_laterhalf": { const [a, b] = phaseIv[v]; lim([[(a + b) / 2, b]]); break; }
          case "motivation": if (!cmp(MOTIVATION[ctx.mood] ?? 5, sign, v)) return null; break;
          case "is_badstart": if (!cmp(0, sign, v)) return null; break;
          case "random_lot": case "random_lot_shared": prob *= v / 100; break;
          case "popularity":
            if (ctx.field && ctx.field.popularity) { if (!cmp(ctx.field.popularity, sign, v)) return null; } else unknown.push(key);
            break;
          case "post_number":
            if (ctx.field && ctx.field.post) { if (!cmp(ctx.field.post, sign, v)) return null; }
            else {
              // 枠番は毎レースくじ引き：出走頭数から各枠に入る確率を出す（9頭立てなら1〜7枠が1頭ずつ、8枠が2頭）
              const N = ctx.pos.N, F = Math.min(8, N), dbl = Math.max(0, N - 8);
              let pp = 0;
              for (let k = 1; k <= F; k++) if (cmp(k, sign, v)) pp += (k > F - dbl ? 2 : 1) / N;
              if (pp <= 0) return null;
              prob *= pp; posKeys.push(key);
            }
            break;
          case "running_style_count_same_rate": {
            const f = ctx.field && ctx.field.counts;
            if (f) { const same = (f[STYLE_NAMES[ctx.style]] || 0) + 1, all = 1 + Object.values(f).reduce((x, y) => x + y, 0); if (!cmp((same / all) * 100, sign, v)) return null; }
            else unknown.push(key);
            break;
          }
          case "running_style_count_nige_otherself": case "running_style_count_senko_otherself":
          case "running_style_count_sashi_otherself": case "running_style_count_oikomi_otherself": {
            const f = ctx.field && ctx.field.counts;
            const name = { nige: "逃げ", senko: "先行", sashi: "差し", oikomi: "追込" }[key.split("_")[3]];
            if (f) { if (!cmp(f[name] || 0, sign, v)) return null; } else unknown.push(key);
            break;
          }
          // 同じスキルの別の効果が発動したあとに続けて発動する、という条件（単独では発動しない）
          case "is_activate_other_skill_detail": dep = true; break;
          default: {
            const pp = styleFit(ctx, key, positionProb(ctx, key, sign, v));
            if (pp == null) unknown.push(key);
            else { if (pp <= 0) return null; prob *= pp; posKeys.push(key); if (SITU_TIMING.has(key)) random = true; }
          }
        }
        if (!region.length) return null;
      }
    }
    // 「序盤／中盤／終盤以降にスキルを〇回発動すると」：その区間のどこかで発動する扱い
    const ACT_PHASE = { activate_count_start: [0, 0], activate_count_middle: [1, 1], activate_count_end_after: [2, 3], activate_count_later_half: null };
    for (const k of Object.keys(ACT_PHASE)) if (k in group) {
      const ph = ACT_PHASE[k];
      region = intersect(region, norm(ph ? [[phaseIv[ph[0]][0], phaseIv[Math.min(ph[1], phaseIv.length - 1)][1]]] : [[D / 2, D]]));
      random = true; if (!region.length) return null;
    }
    // 追い比べ（compete_fight_count）は最終直線で起きるので、最終直線のどこかで発動する扱い
    if ("compete_fight_count" in group) { region = intersect(region, norm([ctx.lastStraight])); random = true; if (!region.length) return null; }
    // 1人走行では判定できない条件（進路変更・追い抜き・残り体力など）が付いていて、発動位置が決まっていないものは、
    // 範囲の先頭（レース開始直後など）で発動する扱いにすると強く出すぎるので、範囲のどこかでランダムに発動する扱いにする
    if (unknown.length && !random && !ft && !dep) random = true;
    return { region, random, allCorner, unknown, prob, ft, posKeys, dep };
  }

  // スキル1つ分の「発動予定」を作る。frac は 0〜1（ランダム位置のどこで発動するか）
  function planSkill(ctx, skill, frac) {
    const out = [];
    const seen = new Set();
    const pats = (skill.raw && skill.raw.effectPatterns) || skill.ep || skill.effectPatterns || [];
    // 続けて発動する効果（is_activate_other_skill_detail）は、先に単独で発動できる効果があるときだけ。位置はその後ろ
    // 前提条件（preconditions）：どれか1つの組が満たせないと発動しない（距離区分・脚質などの固定条件もここに入っていることがある）
    const preOk = (p) => {
      if (!p.preconditions || !p.preconditions.length) return { ok: true, prob: 1 };
      const rs = p.preconditions.map((g) => groupRegion(ctx, g)).filter(Boolean);
      return rs.length ? { ok: true, prob: Math.max(...rs.map((r) => r.prob ?? 1)) } : { ok: false };
    };
    const exclusive = /効果が変わ|または|もしくは/.test(skill.desc || "");
    const ordered = pats.map((p) => {
      const pre = preOk(p);
      const regs = pre.ok ? (p.conditions && p.conditions.length ? p.conditions : [{}]).map((g) => groupRegion(ctx, g)).filter(Boolean) : [];
      if (pre.prob < 1) for (const r of regs) r.prob = (r.prob ?? 1) * pre.prob;
      return { p, regs };
    });
    const mains = ordered.filter((o) => o.regs.length && !o.regs[0].dep);
    for (const { p, regs } of ordered.filter((o) => !o.regs.length || !o.regs[0].dep).concat(ordered.filter((o) => o.regs.length && o.regs[0].dep))) {
      if (!regs.length) continue;
      if (regs[0].dep && !mains.length) continue;
      // 効果の種類が同じパターンは「条件で強さが変わる」分岐なので、最初に発動できる1つだけ採用する
      const sig = (p.effects || []).map((e) => e.target).join(",");
      // 他のウマ娘にかかる効果（デバフ・味方向けなど。rangeType が 1 以外）は自分の走りに入れない
      if (!(p.effects || []).some(selfEff)) continue;
      const r = regs[0];
      let pos = r.random ? pointAt(r.region, frac) : r.region[0][0];
      if (r.dep) { const first = out.find((x) => !x.dep); if (!first) continue; if (first.pos > pos) pos = first.pos; }
      const dur = p.baseTime > 0 ? (p.baseTime / 10000) * (ctx.D / 1000) : 0;
      // 全開スパート中が条件のものは、全開スパート開始位置〜ゴールの中の割合で発動位置を決める（走行中に確定）
      const plan = { pos: r.ft ? Infinity : pos, ftFrac: r.ft ? (r.random ? frac : 0) : null, dur, passive: p.baseTime < 0, effects: (p.effects || []).filter(selfEff), wb: WIT_BOOST_RARITY.has(skill.rarity), random: r.random, unknown: r.unknown, prob: r.prob, posKeys: r.posKeys, alts: [], dep: !!r.dep };
      // 続けて発動する効果（dep）は、同じ種類の効果でも分岐ではなく上乗せなので別に積む
      if (!r.dep && seen.has(sig)) { const main = out.find((x) => x.sig === sig && !x.dep); if (main) main.alts.push(plan); continue; }
      // 効果の種類が一部重なるパターン（「〜だと速度が上がる、さらに〜なら前に出る」のように、条件を足すと効果が増える版）も分岐。
      // 片方だけが発動する（両方を足すと同じ速度アップを二重に数えてしまう）
      if (!r.dep) { const tg = new Set(plan.effects.map((e) => e.target)); const main = out.find((x) => !x.dep && x.effects.some((e) => tg.has(e.target))); if (main) { main.alts.push(plan); continue; } }
      // 「〜だと効果が変わり」「または」と説明されるスキルは、効果の種類が違っても分岐（どれか1つだけ発動）
      if (!r.dep && exclusive) { const main = out.find((x) => !x.dep); if (main) { main.alts.push(plan); continue; } }
      if (r.dep) { out.push(plan); continue; }
      seen.add(sig);
      plan.sig = sig;
      out.push(plan);
      // クールタイムが短いスキル（基準30秒×距離/1000）は、「どこかのコーナー」の発動ポイントが複数あるため2回以上発動しうる。
      // ゲームの仕組み（all_corner_random）：レース前に最大4つの発動ポイントを置く。コーナーを長さに関係なく等確率で1つ選び、その中の
      // ランダムな位置に置く→そのコーナーの残り（10m以上あれば）と、それより後のコーナーを候補にして繰り返す。
      // 最初のポイントで発動し、クールタイムが明けたあとのポイントで再発動する。frac を種にして配置を決める（サンプルごとに違う配置）
      // ※「どこかの直線」（straight_random）は直線を1つ選んで1か所だけなので、2回は発動しない
      if (ctx.opts.refire !== false && r.allCorner && p.cooldownTime > 0 && plan.dur > 0) {
        let seed = (Math.floor(frac * 1e6) * 2654435761) >>> 0;
        const rnd = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
        let cand = ivs(ctx.corners).map(([a, b]) => [a, b]);
        const trig = [];
        while (trig.length < 4 && cand.length) {
          const k = Math.floor(rnd() * cand.length);
          const [a, b] = cand[k];
          const q = a + rnd() * Math.max(0, b - a - 10);
          trig.push(q);
          const rest = b - (q + 10) >= 10 ? [[q + 10, b]] : [];
          cand = [...rest, ...cand.slice(k + 1)];
        }
        const inR = trig.filter((q) => r.region.some(([a, b]) => q >= a && q <= b));
        if (inR.length) {
          const cdSec = (p.cooldownTime / 10000) * (ctx.D / 1000);
          const cdDist = cdSec * (20 - (ctx.D - 2000) / 1000); // 基準速度（m/s）でクールタイムを距離に直す
          const fires = [inR[0]];
          for (const q of inR.slice(1)) if (q >= fires[fires.length - 1] + cdDist) fires.push(q);
          plan.pos = fires[0];
          for (const q of fires.slice(1)) out.push({ ...plan, pos: q, alts: [], refire: true });
        }
      }
    }
    return out;
  }

  /* ---------- 走行計算 ---------- */
  // 1回分の決定論の走行。force が {speed, startPos} のときは、終盤に入ってから startPos までは終盤の基準速度で巡航し、
  // startPos で speed のスパートに入る（抽選モデルの候補ラン用）。force が null のときは従来どおり decideSpurt で決める。
  // resume に発見ランの終盤入口スナップショットを渡すと、そこから走り直す（入口より前の走行は候補間で共通なので、
  // 状態を丸ごと引き継ぐことで結果を変えずに候補ランのコストを終盤分だけにする）
  function runSingle(ctx, plans, force, resume) {
    const { D, V0, style, apt } = ctx;
    const st = { ...ctx.stats };
    // 常時発動（ステータス上昇）のスキルを先に反映
    const timed = [];
    let passiveWit = 0;
    for (const pl of plans) {
      if (pl.passive) {
        for (const e of pl.effects) {
          const v = e.value / 10000;
          if (e.target === 1) st.spd += v; else if (e.target === 2) st.sta += v; else if (e.target === 3) st.pow += v;
          else if (e.target === 4) st.gut += v; else if (e.target === 5) { st.wit += v; passiveWit += v; }
          else if (e.target === 32) { st.spd += v; st.sta += v; st.pow += v; st.gut += v; st.wit += v; passiveWit += v; } // 全ステータス
        }
      } else timed.push({ ...pl, fired: false });
    }
    // 賢さスキル強化の基礎値に使う賢さ（mee1080 の calcWisdom：表示値×やる気＋パッシブの賢さ上昇、整数化）
    const witCalc = Math.trunc(ctx.witForBoost + passiveWit);
    timed.sort((a, b) => a.pos - b.pos);
    const maxHP = 0.8 * STRAT_HP[style] * st.sta + D;
    const distSpd = DIST_SPEED[apt.dist] ?? 1;
    const accBase = 0.0006 * Math.sqrt(500 * st.pow) * (SURF_ACCEL[apt.surf] ?? 1) * (DIST_ACCEL[apt.dist] ?? 1);
    const accUp = 0.0004 * Math.sqrt(500 * st.pow) * (SURF_ACCEL[apt.surf] ?? 1) * (DIST_ACCEL[apt.dist] ?? 1);
    const gutsCoef = 1 + 200 / Math.sqrt(600 * st.gut);
    const lateBase = V0 * STRAT_SPEED[style][2] + Math.sqrt(500 * st.spd) * distSpd * 0.002;
    const spurtMax = (lateBase + 0.01 * V0) * 1.05 + Math.sqrt(500 * st.spd) * distSpd * 0.002 + Math.pow(450 * st.gut, 0.597) * 0.0001;
    const vMin = 0.85 * V0 + Math.sqrt(200 * st.gut) * 0.001;
    const rate = (v, late) => (20 * Math.pow(v - V0 + 12, 2)) / 144 * ctx.hpCoef * (late ? gutsCoef : 1);
    // スタミナ勝負・脚色十分は、パッシブ（常時発動のステータス上昇）を反映したあとのステータスで判定する
    const slbSpeed = st.sta > 1200 ? Math.sqrt(st.sta - 1200) * 0.0085 * slbDistCoef(D) : 0;
    let slbOn = false;
    // 脚色十分の活動係数：掛かりが確定している扱いなら0.8、位置取り争いが起きる条件なら0.98、それ以外は1.0
    const cpAct = ctx.opts.rushed === "always" ? 0.8 : ctx.comp.spot ? 0.98 : 1.0;
    const cpAccel = st.pow > 1200 ? Math.sqrt((st.pow - 1200) * 130) * 0.001 * CP_ACCEL_COEF[style][["短", "マイル", "中", "長"].indexOf(distCat(D))] * cpAct : 0;
    const cpDur = 3 * (CP_TIME_COEF[distCat(D)] ?? 1);
    let cpStart = null;

    let pos = 0, v = 3, hp = maxHP, t = 0, spurtV = null, startDash = true;
    let hpAtLate = null, needFull = null;
    // 抽選モデルの候補ラン用：未発動のスパート指定と、終盤入口の記録（候補の構築に使う）
    let pendingSpurt = null, spurtEntry = null, latePos = null;
    // 発見ランで終盤入口に差しかかったときの状態の控え（候補ランがここから再開する）
    let snapshot = null;
    // 全開スパート（仮モデル）の状態
    let ftStart = null, ftExtra = 0;
    // 持久力温存：中盤のあいだ2秒ごとに「残りを全力スパートで走り切れるか」を判定し、足りなければ発生とみなす
    // （公開資料に閾値の式がないため、位置取り調整に使う分は conserveMargin（最大HPに対する割合）で上乗せする）
    let nextCheck = 0, consumed = 0, consumedAtLate = null;
    const checks = [];
    // 全開スパート加速度：しらす丼シミュレーター ver.5.0 配布スプレッドシート本体の実装（sim1/sim2 の M120、ver.5.1 でも同一）
    //   = 0.068 × 終盤加速度 ÷ (コース全長/1000)^1.5
    // 1.5 は距離比への指数であり、紹介記事の文字列「0.068*終盤加速度/(コース全長/1000)*1.5」（×1.5 と読める）とは異なる。
    // 終盤加速度は db!AI33 ＝ accBase × 脚質の終盤加速係数に相当する
    const ftBaseAcc = 0.068 * (accBase * STRAT_ACCEL[style][2]) / Math.pow(D / 1000, 1.5);
    const active = []; // {kind, val, end}
    let minHp = maxHP;
    const decideSpurt = () => {
      const remain = D - pos - 60;
      const need = (sv) => (rate(sv, true) * Math.max(0, remain)) / sv;
      if (hp >= need(spurtMax)) return spurtMax;
      let lo = lateBase, hi = spurtMax;
      if (hp < need(lo)) return lateBase;
      for (let i = 0; i < 20; i++) { const m = (lo + hi) / 2; if (hp >= need(m)) lo = m; else hi = m; }
      return lo;
    };
    // 賢さによる目標速度の揺らぎ（区間ごとの乱数）の平均値。ラストスパートには掛からない
    const witMax = (st.wit / 5500) * Math.log10(st.wit * 0.1);
    const witMean = ctx.opts.witNoise ? (witMax + (witMax - 0.65)) / 2 / 100 : 0;
    // 下り坂加速モード：毎秒 賢さ×0.04% で入り、毎秒20%で抜ける → 下り坂で過ごす時間のうち入っている割合の期待値
    const q = Math.min(1, st.wit * 0.0004);
    const downFrac = ctx.opts.downhill ? q / (q + 0.2) : 0;
    // 掛かり：区間2〜9のどこか（平均で区間5.5）から始まる。期待値モードでは確率×期待持続時間ぶんだけ消費を1.6倍にする
    const rushP = ctx.opts.rushed === "always" ? 1 : ctx.opts.rushed === "expected" ? rushedChance(st.wit) : 0;
    const rushDur = ctx.opts.rushed === "always" ? 12 : RUSHED_EXPECTED_SEC;
    const rushStart = (D / 24) * 5.5;
    let rushT0 = null;
    // 位置取り争い：150m地点から、根性で決まる時間だけ。区間9に入ると必ず終わる。目標速度＋、消費1.4倍
    const spotDur = ctx.comp.spot ? Math.pow(700 * st.gut, 0.5) * 0.012 : 0;
    const spotV = Math.pow(500 * st.gut, 0.6) * 0.0001;
    let spotT0 = null, spotHp = 0;
    // リード確保：区間11〜15のあいだ、期待発動回数×1回の消費を距離に応じて均等に差し引く（速度の上乗せは入れない）
    const slA = (D * 10) / 24, slB = (D * 15) / 24;
    const slBase = ctx.comp.lead ? (ctx.opts.secureLeadBase || 0) * SL_STYLE_HP[style] * slDistCoef(D) : 0;
    let slHp = 0, slN = 0;
    // その他の位置取り（ポジションキープ・ペースアップ等）による消費の補正：序盤〜中盤の消費に脚質ごとの割合を上乗せ
    const posExtra = 1 + (((ctx.opts.posExtra || {})[STYLE_NAMES[style]] || 0) / 100);
    let reachPos = null, reachT = null, lateT0 = null;
    const slopeAt = (p) => { for (const [a, b, g] of ctx.ups) if (p >= a && p < b) return g; for (const [a, b, g] of ctx.downs) if (p >= a && p < b) return g; return 0; };

    // 候補ラン：終盤入口の状態を引き継ぐ。終盤より前で変わる状態はここにあるものが全てで、
    // 終盤以降でしか変わらない状態（スパート・全開・スタミナ勝負・脚色十分・到達地点など）は初期値のまま始まる。
    // timed は発動済みフラグと発動位置が書き換わるので候補ごとに複写し、active は要素が書き換わらないので配列だけ複写する
    if (resume) {
      pos = resume.pos; v = resume.v; hp = resume.hp; t = resume.t; startDash = resume.startDash;
      minHp = resume.minHp; consumed = resume.consumed; nextCheck = resume.nextCheck;
      rushT0 = resume.rushT0; spotT0 = resume.spotT0; spotHp = resume.spotHp; slHp = resume.slHp; slN = resume.slN;
      timed.length = 0;
      for (const p of resume.timed) timed.push({ ...p });
      active.length = 0;
      for (const a of resume.active) active.push(a);
      checks.length = 0;
      for (const c of resume.checks) checks.push(c);
    }

    let guard = 0;
    while (pos < D && guard++ < 200000) {
      const phase = pos < ctx.phaseIv[0][1] ? 0 : pos < ctx.phaseIv[1][1] ? 1 : pos < ctx.phaseIv[2][1] ? 2 : 3;
      if (phase >= 2 && spurtV === null) {
        // 候補ラン再開用に、入口の手前（この刻みの処理をする前）の状態を控える。再開側は checks を読みだけに使う
        if (!resume && !snapshot) snapshot = { pos, v, hp, t, startDash, minHp, consumed, nextCheck, rushT0, spotT0, spotHp, slHp, slN, checks, timed: timed.map((p) => ({ ...p })), active: active.slice() };
        hpAtLate = hp;
        latePos = pos;
        needFull = (rate(spurtMax, true) * Math.max(0, D - pos - 60)) / spurtMax;
        if (force) {
          // 候補ラン：開始位置までは終盤の基準速度で巡航する
          spurtV = lateBase;
          spurtEntry = force.speed;
          pendingSpurt = force;
        } else {
          spurtV = decideSpurt();
          spurtEntry = spurtV;
          // 脚色十分はラストスパート開始の瞬間から効く
          if (cpAccel > 0 && cpStart === null) cpStart = t;
        }
      }
      // 候補ラン：スパート開始位置に届いたら指定速度のスパートに入る（脚色十分もこの瞬間から効く）
      if (pendingSpurt && pos >= pendingSpurt.startPos) {
        spurtV = pendingSpurt.speed;
        pendingSpurt = null;
        if (cpAccel > 0 && cpStart === null) cpStart = t;
      }
      // スキル発動
      for (const s of timed) {
        if (s.ftFrac != null && ftStart !== null && s.pos === Infinity) s.pos = ftStart + s.ftFrac * (D - ftStart);
        if (s.fired || pos < s.pos) continue;
        s.fired = true;
        for (const e of s.effects) {
          const val = e.value / 10000;
          // 賢さスキル強化：倍率は発動した瞬間のフェーズで決まり、効果中はその値で固定される（mee1080 は発動時に OperatingSkill へ値を保持する）。
          // 対象は目標速度アップ（27）と「前に出る（減速あり）」（22）の持続分のみで、22 の発動直後の現在速度への上乗せ分と
          // 現在速度アップ（21）には掛からない（mee1080 の InvokedSkill が speedWithDecel の即時加算と currentSpeed を強化対象外にしているため）
          const wb = s.wb && !ctx.witBoostOff && val > 0 && (e.target === 27 || e.target === 22) ? witSkillBoost(witCalc, style, phase) : 0;
          if (e.target === 9) {
            // 「持久力をすごく使ってしまうことがある」型の大きな消費は、良い方の結果で評価する
            // 候補ランでは回復してもスパートを決め直さない（実ゲームにある再抽選は未実装：既知の残ギャップ）
            if (val > -0.5) { hp = Math.min(maxHP, hp + maxHP * val); if (phase >= 2 && !force) spurtV = decideSpurt(); }
          }
          else if (e.target === 27) active.push({ kind: "target", val: val * (1 + wb), end: t + s.dur });
          else if (e.target === 31) active.push({ kind: "accel", val, end: t + s.dur });
          // 「前に出る」系：効果時間中は現在速度ごと押し上げる。21 は終了時に上乗せ分を戻し、22 は自然に減速させる
          else if (e.target === 21) { v += val; active.push({ kind: "target", val, end: t + s.dur }); active.push({ kind: "current", val, end: t + s.dur }); }
          else if (e.target === 22) { v += val; active.push({ kind: "target", val: val * (1 + wb), end: t + s.dur }); }
          else if (e.target === 48) active.push({ kind: "nobi", val, end: t + s.dur });
        }
      }
      let tgtSkill = 0, accSkill = 0, nobi = 0;
      for (let i = active.length - 1; i >= 0; i--) {
        const a = active[i];
        if (t >= a.end) { if (a.kind === "current") v -= a.val; active.splice(i, 1); continue; }
        if (a.kind === "target") tgtSkill += a.val; else if (a.kind === "accel") accSkill += a.val; else if (a.kind === "nobi") nobi += a.val;
      }
      const slope = slopeAt(pos);
      let target = phase <= 1 ? V0 * STRAT_SPEED[style][phase] * (1 + witMean) : spurtV;
      if (slope > 0) target -= (slope * 200) / st.pow;
      if (slope < 0 && phase <= 1) target += downFrac * (0.3 + Math.abs(slope) / 10);
      target += tgtSkill;
      const inSpot = spotDur > 0 && pos >= 150 && pos < (D * 8) / 24 && (spotT0 === null || t - spotT0 < spotDur);
      if (inSpot) { if (spotT0 === null) spotT0 = t; target += spotV; }
      // スタミナ勝負：全力スパートで最高速度に届いたら、以後ゴールまで目標速度にバフを上乗せする（届いた判定は全開スパートと同じ）
      if (slbSpeed > 0 && phase >= 2) {
        if (!slbOn && spurtV >= spurtMax - 1e-6 && v >= spurtMax - 0.01) slbOn = true;
        if (slbOn) target += slbSpeed;
      }
      // 全開スパート：全力スパート中に最高速度へ届いた瞬間から、最高速度を少しずつ上げ続ける（坂やデバフによる減速は判定から除く）
      if (ctx.ft.on && phase >= 2 && hp > 0) {
        if (ftStart === null && spurtV >= spurtMax - 1e-6 && v >= spurtMax - 0.01) ftStart = pos;
        if (ftStart !== null) {
          const before = ftExtra;
          ftExtra = Math.min(ctx.ft.maxGain, ftExtra + (ftBaseAcc + nobi * ctx.ft.coef) * DT);
          v += ftExtra - before;
          target += ftExtra;
        }
      }
      if (hp <= 0) target = vMin;
      if (startDash && v >= 0.85 * V0) startDash = false;
      let a;
      if (v < target) {
        const aN = (slope > 0 ? accUp : accBase) * STRAT_ACCEL[style][Math.min(phase, 2)] + accSkill + (cpStart !== null && t < cpStart + cpDur ? cpAccel : 0);
        a = aN + (startDash ? 24 : 0);
        let vn = v + a * DT;
        // スタートダッシュは0.85×基準速度に届いた時点で終わる。刻みの途中で届いたら、残りの時間は通常の加速にする
        // （刻み幅のせいで終了時の速度が最大1.6m/sぶれ、パワーなどのわずかな差でタイムが大きく飛ぶのを防ぐ）
        if (startDash && vn > 0.85 * V0) { const tt = Math.max(0, (0.85 * V0 - v) / a); vn = 0.85 * V0 + aN * (DT - tt); startDash = false; }
        v = Math.min(target, vn);
      } else if (v > target) {
        v = Math.max(target, v + DECEL[phase] * DT);
      }
      let status = 1;
      if (slope < 0 && phase <= 1) status *= 1 - 0.6 * downFrac;
      if (phase <= 1) status *= posExtra;
      if (inSpot) status *= 1.4;
      if (rushP > 0 && pos >= rushStart) {
        if (rushT0 === null) rushT0 = t;
        if (t - rushT0 < rushDur) status *= 1 + 0.6 * rushP;
      }
      let use = rate(v, phase >= 2) * status * DT;
      if (inSpot) spotHp += use - use / 1.4;
      if (slBase > 0 && pos >= slA && pos < slB) {
        const n = (DT / 2) * SL_PER_CHECK; // この刻みで起きる期待発動回数
        slN += n; slHp += n * slBase; use += n * slBase;
      }
      hp -= use;
      consumed += use;
      if (phase >= 2 && lateT0 === null) lateT0 = t;
      // 終盤：ラストスパートの目標速度に届いた地点（加速スキルの効き具合の目安）
      if (phase >= 2 && reachPos === null && spurtV !== null && !pendingSpurt && v >= spurtV - 0.01) { reachPos = pos; reachT = t - lateT0; }
      if (phase >= 2 && consumedAtLate === null) consumedAtLate = consumed;
      // 中盤（位置取り調整が起きる区間）のあいだ、2秒ごとに判定点を記録（判定そのものは走行後にまとめて行う）
      // 位置取り調整（＝持久力温存の判定）は中盤の後半（区間11以降）だけで起きる
      if (phase === 1 && pos >= slA && t >= nextCheck) { nextCheck = t + 2; checks.push({ pos, hp, consumed }); }
      if (hp < minHp) minHp = hp;
      pos += v * DT;
      t += DT;
    }
    // 持久力温存の判定：各判定点で「そこから中盤の終わりまでに使う体力（回復を除く）＋終盤を全力で走る体力＋予備」が残っているか
    const needLate = (rate(spurtMax, true) * Math.max(0, D - ctx.phaseIv[2][0] - 60)) / spurtMax;
    let conserveAt = null, conserveWorst = 0, conserveRaw = -Infinity;
    for (const c of checks) {
      const midUse = (consumedAtLate ?? consumed) - c.consumed;
      const short = (midUse + needLate) * (ctx.opts.conserveTarget || CONSERVE_TARGET) + maxHP * (ctx.opts.conserveMargin || 0) - c.hp;
      if (short > conserveWorst) conserveWorst = short;
      if (short > conserveRaw) conserveRaw = short;
      if (short > 0 && conserveAt === null) conserveAt = c.pos;
    }
    // ゴール線を越えた分を戻して、到達時刻を補間
    const over = pos - D;
    const finish = t - over / Math.max(v, 1);
    return { time: finish, maxHP, hpLeft: hp, minHp, spurt: spurtV, spurtMax, finalSpeed: v, hpAtLate, needFull, fullSpurt: spurtV >= spurtMax - 1e-6 && hp > 0,
      rushedChance: rushedChance(st.wit), courseMod: ctx.courseMod, ftStart, ftGain: ftExtra,
      slbOn, slbSpeed, cpAccel, cpStart, cpDur,
      conserveAt, conserveShort: conserveWorst, conserveGap: -conserveRaw,
      lateStart: ctx.phaseIv[2][0], reachPos, reachT, spotHp, secureLeadHp: slHp, secureLeadN: slN, comp: ctx.comp,
      // 抽選モデルの候補構築に使う終盤入口の状態と、その入口からの再開用スナップショット（公開の run() では取り除く）
      probe: { latePos, spurtEntry, lateBase, spurtMax, gutsCoef, wit: st.wit, hpAtLate, snapshot } };
  }

  /* ---------- 終盤スパートの抽選モデル ---------- */
  // 実ゲームでは終盤の入口で、スパート速度と開始位置の組である候補を予測タイム順に並べ、
  // 確率 p = (15 + 0.05×賢さ)% で先頭から順に受諾判定する（最後の候補が残りの確率を引き受ける）。
  // 候補の構築は実ゲームの再構築コード（GlobalSim の retail_spurt.rs の choose）に準拠する：
  //   残り距離 = (距離 − 終盤入口の位置) − 60（buffer）。各速度（最高スパート速度から 0.1 m/s 刻みで終盤の基準速度まで）について、
  //   スプリント距離 sd を残り距離から 30m ずつ減らしながら、巡航分とスプリント分の体力消費の合計が残り体力に収まり、
  //   かつ開始位置がゴール手前 100m より前（latest_from_goal）になる最大の sd を取る。
  //   開始位置 = (距離 − 60) − sd、予測タイム = (残り − sd) / 基準速度 + sd / 速度。
  // mee1080 の候補グリッドには、基準速度を下回る速度から始まり予測タイムが最速化して確率を吸収する人工物候補があるため採用しない。
  // 全力スパートに届く場合と、どの候補も買えない（巡航のみ）場合は抽選自体が起きない。
  // 戻り値：確率の累積が 99.9% に達した所で打ち切り、切り捨て分を最後の保持候補に寄せた候補列（重みの合計は1）。候補がなければ null
  function spurtPlan(ctx, probe) {
    const D = ctx.D;
    const remain = Math.max(0, (D - probe.latePos) - 60);
    const hp = probe.hpAtLate;
    const { lateBase, spurtMax } = probe;
    const rateLate = (v) => (20 * Math.pow(v - ctx.V0 + 12, 2)) / 144 * ctx.hpCoef * probe.gutsCoef;
    const baseCost = rateLate(lateBase); // 巡航速度での1秒あたりの体力消費
    const latest = D - 100;
    const candidate = (speed) => {
      const cost = rateLate(speed);
      for (let sd = remain; sd > 0; sd -= 30) {
        const slowTime = (remain - sd) / lateBase;
        const fastTime = sd / speed;
        const start = (D - 60) - sd;
        if (hp >= slowTime * baseCost + fastTime * cost && start < latest) return { speed, startPos: start, pred: slowTime + fastTime };
      }
      return null;
    };
    const cands = [];
    const lower = Math.min(lateBase, spurtMax);
    let speed = spurtMax;
    for (let i = 0; i < 101; i++) {
      const c = candidate(speed);
      if (c) cands.push(c);
      speed -= 0.1;
      if (speed <= lower) break;
    }
    if (!cands.length) return null;
    cands.sort((a, b) => a.pred - b.pred);
    const p = Math.min(1, (15 + 0.05 * probe.wit) / 100);
    const out = [];
    let cum = 0;
    for (let i = 0; i < cands.length; i++) {
      const last = i === cands.length - 1;
      const w = last ? 1 - cum : Math.pow(1 - p, i) * p;
      if (last || cum + w >= 0.999) { out.push({ speed: cands[i].speed, startPos: cands[i].startPos, w: 1 - cum }); break; }
      out.push({ speed: cands[i].speed, startPos: cands[i].startPos, w });
      cum += w;
    }
    return out;
  }

  // 公開の走行計算：まず従来の決定論で1回走らせ（発見ラン）、終盤入口の状態から抽選の候補を構築する。
  // 候補がある場合は候補ごとに走らせ、ゴールタイム・最終速度・スパート速度を確率重みで平均した期待値を返す。
  // 速度と開始位置を別々に平均すると実在しない「速くて早い」候補が合成されてしまうため、必ず候補の組のまま走らせる。
  // 体力や温存判定などの他の返り値は発見ランのものを使う（従来の判定系を変えない）
  function run(ctx, plans) {
    const disc = runSingle(ctx, plans, null);
    const probe = disc.probe;
    const out = { ...disc };
    delete out.probe;
    if (!probe || probe.spurtEntry == null || probe.spurtEntry >= disc.spurtMax - 1e-9) return out; // 全力スパート：抽選なし
    const plan = spurtPlan(ctx, probe);
    if (!plan) return out; // 買える候補なし：巡航のみ
    const snap = probe.snapshot || null;
    let time = 0, finalSpeed = 0, spurt = 0;
    for (const c of plan) {
      const r = runSingle(ctx, plans, c, snap);
      time += c.w * r.time;
      finalSpeed += c.w * r.finalSpeed;
      spurt += c.w * r.spurt;
    }
    out.time = time;
    out.finalSpeed = finalSpeed;
    out.spurt = spurt;
    return out;
  }

  /* ---------- 公開関数 ---------- */
  function baseline(ctx, extraPlans) { return run(ctx, extraPlans || []); }

  // スキル1つの獲得バ身。ランダム位置のスキルは samples 回ずらして平均・最小・最大を出す。
  function skillBashin(ctx, skill, opts) {
    const samples = (opts && opts.samples) || 12;
    const base = (opts && opts.base) || run(ctx, (opts && opts.basePlans) || []);
    // noHeal：持久力回復の効果を外して、速度・加速・前に出る効果だけで評価する（回復の要否はスタミナの判定で別に見る）
    const strip = (plans) => !(opts && opts.noHeal) ? plans : plans.map((p) => ({ ...p, effects: p.effects.filter((e) => !(e.target === 9 && e.value > 0)), alts: (p.alts || []).map((a) => ({ ...a, effects: a.effects.filter((e) => !(e.target === 9 && e.value > 0)) })) }));
    const first = strip(planSkill(ctx, skill, 0.5));
    if (!first.length) return { ok: false, reason: "このレースでは発動しない" };
    const isRandom = first.some((p) => p.random);
    const n = isRandom ? samples : 1;
    // 条件で強さが分岐するスキルは「強い方の成立確率×強い方＋外れたとき弱い方」の期待値にする
    const variantsOf = (plans) => {
      const main = plans.find((p) => p.alts && p.alts.length);
      if (!main) return [{ w: plans.reduce((a, p) => a * (p.prob ?? 1), 1), plans }];
      const chain = [main, ...main.alts];
      // 人気など、出走の想定が未定の条件で強さが分かれるものは、分岐どうしが両立しない（4番人気以下／3番人気以内など）。
      // 未定のまま両方を「満たす」扱いで足すと二重に数えるので、成立確率がいちばん高い分岐1つだけで評価する
      if (chain.every((c) => (c.unknown || []).some((k) => /^popularity/.test(k)))) {
        const best = chain.reduce((a, c) => ((c.prob ?? 1) > (a.prob ?? 1) ? c : a), chain[0]);
        return [{ w: best.prob ?? 1, plans: [...plans.filter((p) => p !== main), best] }];
      }
      const out = []; let rest = 1;
      for (const c of chain) {
        const pc = c.prob ?? 1;
        const others = plans.filter((p) => p !== main).map((p) => p);
        out.push({ w: rest * pc, plans: [...others, c] });
        rest *= 1 - pc;
        if (rest < 1e-6) break;
      }
      return out;
    };
    const basePlans = (opts && opts.basePlans) || [];
    const vals = [];
    let pAny = 0;
    for (let i = 0; i < n; i++) {
      const frac = n === 1 ? 0.5 : (i + 0.5) / n;
      const vars = variantsOf(strip(planSkill(ctx, skill, frac)));
      let acc = 0;
      for (const vr of vars) {
        if (vr.w <= 0) continue;
        const r = run(ctx, [...basePlans, ...vr.plans]);
        acc += vr.w * (((base.time - r.time) * base.finalSpeed) / BASHIN_M);
      }
      if (i === 0) pAny = vars.reduce((a, vr) => a + vr.w, 0);
      vals.push(acc);
    }
    const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
    // 下位25%点（ランダム位置のスキルを控えめに見るとき用）
    const sv = vals.slice().sort((a, b) => a - b), qi = (sv.length - 1) * 0.25, q25 = sv[Math.floor(qi)] + (sv[Math.ceil(qi)] - sv[Math.floor(qi)]) * (qi - Math.floor(qi));
    const unknown = [...new Set(first.flatMap((p) => p.unknown))];
    const posKeys = [...new Set(first.flatMap((p) => [...(p.posKeys || []), ...(p.alts || []).flatMap((a) => a.posKeys || [])]))];
    return { ok: true, mean, q25, min: Math.min(...vals), max: Math.max(...vals), random: isRandom, unknown, prob: pAny, folded: true, posKeys };
  }

  // 賢さによる発動率（パッシブ以外）
  function activationRate(ctx) { return Math.max(0.2, 1 - 90 / ctx.stats.wit); }

  // スキル群をまとめて受け取り、発動するものだけを残した計画を返す（回復の積み上げ評価用）
  function plansFor(ctx, skills) { return skills.flatMap((s) => planSkill(ctx, s, 0.5)); }

  return { buildContext, run, baseline, skillBashin, planSkill, plansFor, activationRate, groupRegion, distCat, BASHIN_M, rushedChance };
});
