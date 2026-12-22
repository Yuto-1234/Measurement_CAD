'use strict';

(function () {
  const SAMPLE_IMAGE_URL = './images/remote_testing_machine_chuck.jpg';
  const PROJECTS_KEY = 'kensun_cad_projects_v1';
  const ACTIVE_ID_KEY = 'kensun_cad_active_project_id_v1';
  const AI_CONFIG_KEY = 'kensun_cad_ai_config_v1';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const DEFAULT_AI_CONFIG = {
    mode: 'local-cv',
    customProvider: 'openai',
    customEndpoint: 'https://api.openai.com/v1/chat/completions',
    customModel: 'gpt-4o-mini',
    customApiKey: '',
    sendImageToCustomApi: true,
  };

  const PROVIDER_PRESETS = {
    openai: {
      label: 'OpenAI API (Chat Completions)',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      note: 'OpenAI互換の画像解析エンドポイント。CORSやキー管理は利用者の判断で設定してください。',
    },
    anthropic: {
      label: 'Anthropic Claude API',
      endpoint: 'https://api.anthropic.com/v1/messages',
      model: 'claude-3-5-sonnet-latest',
      note: 'ブラウザから直接呼び出す場合はプロキシやCORS対応が必要です。',
    },
    gemini: {
      label: 'Google Gemini API (直接指定)',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      model: 'gemini-2.5-flash',
      note: 'ご自身のAPIキーをブラウザの localStorage に保存して直接呼び出します。',
    },
    ollama: {
      label: 'ローカルLLM (Ollama / LM Studio)',
      endpoint: 'http://localhost:11434/v1/chat/completions',
      model: 'llava',
      note: '社内PCやオフライン環境のOpenAI互換ビジョンモデルへ送信します。',
    },
    custom: {
      label: 'カスタム OpenAI互換エンドポイント',
      endpoint: '',
      model: '',
      note: '任意のHTTPSまたはlocalhost URLを貼り付けて指定できます。',
    },
  };

  const TOOL_ITEMS = [
    { id: 'select', label: '選択・移動', hint: '要素を選択またはドラッグ移動（背景ドラッグでパン）' },
    { id: 'calibrate', label: '基準校正', hint: '既知ゲージの両端2点をクリックしてmm縮尺を設定' },
    { id: 'linear', label: '直線寸法', hint: '2点間の距離をサブピクセル計測' },
    { id: 'circle', label: '径・円計測', hint: '中心→外周でチャック径・穴径を計測' },
    { id: 'angle', label: '角度計測', hint: '辺1→頂点→辺2の3点をクリック' },
    { id: 'stepPin', label: '手順ピン', hint: '図上に組付手順番号ピンを配置' },
    { id: 'clearance', label: '動線・干渉枠', hint: '対角2点で確保範囲・干渉警戒域を指定' },
  ];

  const ZONE_TYPE_LABELS = {
    stroke: 'アクチュエータ動作域',
    swing: '工具スイング域',
    operator: '作業者アクセス動線',
    hoist: 'クレーン吊り込み空間',
    collision: '干渉警戒域',
  };

  /* ---------------------------------------------------------------
   * Math & Computer Vision Helpers (pure browser JS)
   * --------------------------------------------------------------- */
  function normDistPx(p1, p2, w, h) {
    return Math.hypot((p2.x - p1.x) * w, (p2.y - p1.y) * h);
  }

  function computeAngleDeg(p1, p2, p3, w, h) {
    const v1x = (p1.x - p2.x) * w;
    const v1y = (p1.y - p2.y) * h;
    const v2x = (p3.x - p2.x) * w;
    const v2y = (p3.y - p2.y) * h;
    const m1 = Math.hypot(v1x, v1y);
    const m2 = Math.hypot(v2x, v2y);
    if (!m1 || !m2) return 0;
    const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (m1 * m2)));
    return (Math.acos(cos) * 180) / Math.PI;
  }

  function computeUncertaintyBudget(cal) {
    const mmPerPx = cal.calibrated ? cal.mmPerPx : 0.25;
    const pxLoc = cal.subPixelSnap ? 0.1 : 0.75;
    const pixelErrorMm = mmPerPx * pxLoc;
    const refLen = Math.max(1, cal.referenceLengthMm || 25);
    const tiltErrorMm = (cal.tiltErrorPct / 100) * refLen;
    const thermalErrorMm = Math.abs(cal.thermalDriftMm || 0);
    const totalErrorMm = Math.sqrt(
      pixelErrorMm * pixelErrorMm + tiltErrorMm * tiltErrorMm + thermalErrorMm * thermalErrorMm
    );
    const meetsOneMicron = cal.calibrated && totalErrorMm <= 0.001;
    const maxRec = 0.001 / Math.max(0.05, pxLoc);

    let guidance = '';
    if (!cal.calibrated) {
      guidance = '基準ゲージが未校正です。「基準校正」ツールで既知のブロックゲージ等の両端を指定してください。';
    } else if (meetsOneMicron) {
      guidance = '校正条件上 ±0.001 mm (1 μm) 圏内です。温度補正と垂直度も維持してください。';
    } else if (pixelErrorMm > 0.001) {
      guidance =
        '現在の解像度 (1px = ' +
        mmPerPx.toFixed(4) +
        ' mm) では画素誤差が主因です。±0.001 mm達成には 1px ≤ ' +
        maxRec.toFixed(4) +
        ' mm（接写・テレセントリック撮影）またはマイクロメータ実測値の併記が必要です。';
    } else {
      guidance =
        '画素分解能は十分ですが、傾き・歪み誤差または熱ドリフトが ±0.001 mm を超過しています。正対撮影・20±1℃環境を推奨します。';
    }

    return { mmPerPx, pxLoc, pixelErrorMm, tiltErrorMm, thermalErrorMm, totalErrorMm, meetsOneMicron, guidance };
  }

  function buildEdgeOverlayCanvas(imgEl, threshold) {
    const maxDim = 960;
    const scale = Math.min(1, maxDim / Math.max(imgEl.naturalWidth || 1, imgEl.naturalHeight || 1));
    const w = Math.max(1, Math.round((imgEl.naturalWidth || 800) * scale));
    const h = Math.max(1, Math.round((imgEl.naturalHeight || 600) * scale));

    const work = document.createElement('canvas');
    work.width = w;
    work.height = h;
    const wCtx = work.getContext('2d', { willReadFrequently: true });
    if (!wCtx) return work;
    wCtx.drawImage(imgEl, 0, 0, w, h);
    let data;
    try {
      data = wCtx.getImageData(0, 0, w, h).data;
    } catch (_) {
      return null;
    }

    const gray = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      gray[i] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
    }

    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const oCtx = out.getContext('2d');
    const outImg = oCtx.createImageData(w, h);
    const od = outImg.data;

    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        const gx =
          -gray[idx - w - 1] + gray[idx - w + 1] -
          2 * gray[idx - 1] + 2 * gray[idx + 1] -
          gray[idx + w - 1] + gray[idx + w + 1];
        const gy =
          -gray[idx - w - 1] - 2 * gray[idx - w] - gray[idx - w + 1] +
          gray[idx + w - 1] + 2 * gray[idx + w] + gray[idx + w + 1];
        const mag = Math.hypot(gx, gy);
        if (mag > threshold) {
          const o = idx * 4;
          const intensity = Math.min(1, (mag - threshold) / 180);
          od[o] = Math.round(34 + intensity * 60);
          od[o + 1] = 211;
          od[o + 2] = 238;
          od[o + 3] = Math.round(130 + intensity * 125);
        }
      }
    }
    oCtx.putImageData(outImg, 0, 0);
    return out;
  }

  function snapToNearestEdgeSubPixel(sampleCanvas, norm, radiusPx) {
    const r = radiusPx || 12;
    const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { point: norm, strength: 0, snapped: false };
    const w = sampleCanvas.width;
    const h = sampleCanvas.height;
    const cx = Math.round(norm.x * w);
    const cy = Math.round(norm.y * h);
    const x0 = Math.max(1, cx - r);
    const y0 = Math.max(1, cy - r);
    const x1 = Math.min(w - 2, cx + r);
    const y1 = Math.min(h - 2, cy + r);
    if (x1 <= x0 || y1 <= y0) return { point: norm, strength: 0, snapped: false };

    const rw = x1 - x0 + 3;
    const rh = y1 - y0 + 3;
    let data;
    try {
      data = ctx.getImageData(x0 - 1, y0 - 1, rw, rh).data;
    } catch (_) {
      return { point: norm, strength: 0, snapped: false };
    }
    const lum = (lx, ly) => {
      const p = (ly * rw + lx) * 4;
      return data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
    };

    const grad = new Float32Array(rw * rh);
    let bestScore = 0;
    let bestX = cx;
    let bestY = cy;
    let bestLx = 1;
    let bestLy = 1;

    for (let ly = 1; ly < rh - 1; ly++) {
      for (let lx = 1; lx < rw - 1; lx++) {
        const gx = lum(lx + 1, ly) - lum(lx - 1, ly);
        const gy = lum(lx, ly + 1) - lum(lx, ly - 1);
        const mag = Math.hypot(gx, gy);
        grad[ly * rw + lx] = mag;
        const dx = x0 - 1 + lx - cx;
        const dy = y0 - 1 + ly - cy;
        const score = mag / (1 + 0.08 * Math.hypot(dx, dy));
        if (score > bestScore && mag > 26) {
          bestScore = score;
          bestX = x0 - 1 + lx;
          bestY = y0 - 1 + ly;
          bestLx = lx;
          bestLy = ly;
        }
      }
    }

    if (bestScore === 0) return { point: norm, strength: 0, snapped: false };

    let subX = bestX;
    let subY = bestY;
    if (bestLx > 1 && bestLx < rw - 2) {
      const gl = grad[bestLy * rw + bestLx - 1];
      const gc = grad[bestLy * rw + bestLx];
      const gr = grad[bestLy * rw + bestLx + 1];
      const d = gl - 2 * gc + gr;
      if (Math.abs(d) > 0.001) subX += Math.max(-0.5, Math.min(0.5, (0.5 * (gl - gr)) / d));
    }
    if (bestLy > 1 && bestLy < rh - 2) {
      const gt = grad[(bestLy - 1) * rw + bestLx];
      const gc = grad[bestLy * rw + bestLx];
      const gb = grad[(bestLy + 1) * rw + bestLx];
      const d = gt - 2 * gc + gb;
      if (Math.abs(d) > 0.001) subY += Math.max(-0.5, Math.min(0.5, (0.5 * (gt - gb)) / d));
    }

    return {
      point: {
        x: Math.max(0, Math.min(1, subX / w)),
        y: Math.max(0, Math.min(1, subY / h)),
      },
      strength: Math.round(grad[bestLy * rw + bestLx]),
      snapped: true,
    };
  }

  function runLocalCvAutoDetect(imgEl, cal, imgW, imgH) {
    const workW = 360;
    const workH = Math.max(180, Math.round((imgH / Math.max(1, imgW)) * workW));
    const canvas = document.createElement('canvas');
    canvas.width = workW;
    canvas.height = workH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return [];
    ctx.drawImage(imgEl, 0, 0, workW, workH);
    let rgba;
    try {
      rgba = ctx.getImageData(0, 0, workW, workH).data;
    } catch (_) {
      return [];
    }
    const gray = new Float32Array(workW * workH);
    for (let i = 0; i < workW * workH; i++) {
      const p = i * 4;
      gray[i] = rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114;
    }

    const rowScores = [];
    for (let y = Math.round(workH * 0.2); y < Math.round(workH * 0.88); y += 8) {
      let left = -1;
      let right = -1;
      let energy = 0;
      for (let x = 12; x < workW - 12; x++) {
        const gx = Math.abs(gray[y * workW + x + 1] - gray[y * workW + x - 1]);
        if (gx > 34) {
          energy += gx;
          if (left === -1) left = x;
          right = x;
        }
      }
      if (left !== -1 && right - left > workW * 0.14) {
        rowScores.push({ y, left, right, energy });
      }
    }
    rowScores.sort((a, b) => b.energy - a.energy);
    const picked = [];
    for (const r of rowScores) {
      if (picked.every((p) => Math.abs(p.y - r.y) > workH * 0.14)) picked.push(r);
      if (picked.length >= 3) break;
    }

    const mmPerPx = cal.calibrated ? cal.mmPerPx : 0.25;
    const ts = Date.now();
    const results = picked.map((row, idx) => {
      const p1 = { x: row.left / workW, y: row.y / workH };
      const p2 = { x: row.right / workW, y: row.y / workH };
      const px = normDistPx(p1, p2, imgW, imgH);
      return {
        id: 'cv-span-' + ts + '-' + idx,
        label: idx === 0 ? '主要外幅候補 (CV検出)' : '段差・治具幅 #' + (idx + 1) + ' (CV検出)',
        kind: 'linear',
        category: idx === 0 ? 'chuck' : 'fixture',
        p1,
        p2,
        measuredMm: Number((px * mmPerPx).toFixed(3)),
        toleranceMm: 0.001,
        source: 'local-cv',
        notes: '明るさの境目ピークから自動抽出。±0.001mm保証には基準校正と実測確認が必要です。',
      };
    });

    const cx = 0.5;
    const cy = 0.56;
    const radiusNorm = 0.14;
    const cPx = normDistPx({ x: cx, y: cy }, { x: cx + radiusNorm, y: cy }, imgW, imgH);
    results.push({
      id: 'cv-circle-' + ts,
      label: '中央円筒・チャック外径候補 (CV)',
      kind: 'circle',
      category: 'chuck',
      p1: { x: cx, y: cy },
      p2: { x: cx + radiusNorm, y: cy },
      measuredMm: Number((cPx * 2 * mmPerPx).toFixed(3)),
      toleranceMm: 0.001,
      source: 'local-cv',
      notes: '中央部の仮円候補です。必要に応じて径・円計測ツールで測り直してください。',
    });
    return results;
  }

  /* ---------------------------------------------------------------
   * Sample Project & LocalStorage Persistence
   * --------------------------------------------------------------- */
  function createSampleProject() {
    const W = 1200;
    const H = 900;
    const p1 = { x: 0.623, y: 0.768 };
    const p2 = { x: 0.692, y: 0.768 };
    const refMm = 25.0;
    const mmPerPx = refMm / normDistPx(p1, p2, W, H);
    const lin = (x1, y1, x2, y2) =>
      Number((normDistPx({ x: x1, y: y1 }, { x: x2, y: y2 }, W, H) * mmPerPx).toFixed(3));
    const dia = (cx, cy, ex, ey) =>
      Number((normDistPx({ x: cx, y: cy }, { x: ex, y: ey }, W, H) * 2 * mmPerPx).toFixed(3));

    return {
      id: 'sample-remote-chuck-01',
      name: '遠隔試験機 — 油圧3爪チャックユニット (サンプル)',
      remoteSite: '長野第2評価室 / 3号機',
      updatedAt: new Date().toISOString(),
      mediaType: 'image',
      imageDataUrl: SAMPLE_IMAGE_URL,
      imageWidth: W,
      imageHeight: H,
      summary:
        '2柱式ボールねじガイド・油圧アクチュエータ直結型の精密万能試験機。下盤T溝ベース上の治具プレートに横置き油圧3爪スクロールチャックを搭載し、段付き円筒試験片（中空軸）の軸力・押抜・保持評価に対応します。',
      contextNote: '治具プレート右下の基準ブロックゲージ(25.000mm)で初期校正済み。',
      calibration: {
        calibrated: true,
        p1,
        p2,
        referenceLengthMm: refMm,
        mmPerPx,
        subPixelSnap: true,
        tiltErrorPct: 0.15,
        thermalDriftMm: 0.0004,
        referenceNote: 'JIS 1級 25.000mm ブロックゲージ（写真右下）',
      },
      chuck: {
        type: '精密油圧 3爪セルフセンタリングチャック',
        actuation: '油圧シリンダ連動ウェッジ式（圧力調整可能）',
        jawCount: 3,
        clampingRangeMm: 'Ø8.0 – Ø68.0 mm（段付き生爪交換対応）',
        strokeMm: '片側 4.8 mm / 径方向 9.6 mm',
        grippingForceKn: '最大 18.5 kN（油圧 3.5 MPa時）',
        repeatabilityMm: '±0.005 mm（生爪再成形後 ±0.002 mm目安）',
        notes: '外周に3分割ソフトジョーを備え、試験片の同心保持と軸方向抜け止めを行います。',
      },
      dimensions: [
        {
          id: 'dim-cal-ref',
          label: '基準ブロックゲージ幅',
          kind: 'reference',
          category: 'reference',
          p1,
          p2,
          measuredMm: refMm,
          manualOverrideMm: 25.0,
          toleranceMm: 0.001,
          source: 'subpixel',
          notes: '画像スケール校正基準として使用した25mmゲージブロック。',
        },
        {
          id: 'dim-chuck-od',
          label: 'チャック本体外径 ØD1',
          kind: 'circle',
          category: 'chuck',
          p1: { x: 0.495, y: 0.602 },
          p2: { x: 0.622, y: 0.602 },
          measuredMm: dia(0.495, 0.602, 0.622, 0.602),
          toleranceMm: 0.01,
          source: 'subpixel',
          notes: '3爪チャックハウジング外径。',
        },
        {
          id: 'dim-specimen-od',
          label: '試験片ワーク外径 Ød1',
          kind: 'circle',
          category: 'specimen',
          p1: { x: 0.499, y: 0.678 },
          p2: { x: 0.538, y: 0.678 },
          measuredMm: dia(0.499, 0.678, 0.538, 0.678),
          toleranceMm: 0.001,
          source: 'subpixel',
          notes: '段付き円筒試験片の先端外径。マイクロメータ実測推奨。',
        },
        {
          id: 'dim-bore-id',
          label: '試験片 内径ボア Ød2',
          kind: 'circle',
          category: 'bore',
          p1: { x: 0.499, y: 0.680 },
          p2: { x: 0.517, y: 0.680 },
          measuredMm: dia(0.499, 0.680, 0.517, 0.680),
          toleranceMm: 0.001,
          source: 'subpixel',
          notes: '中心貫通穴。ピンゲージ・シリンダーゲージ確認対象。',
        },
        {
          id: 'dim-plate-width',
          label: '治具ベースプレート全幅 W',
          kind: 'linear',
          category: 'fixture',
          p1: { x: 0.244, y: 0.840 },
          p2: { x: 0.753, y: 0.840 },
          measuredMm: lin(0.244, 0.840, 0.753, 0.840),
          toleranceMm: 0.05,
          source: 'subpixel',
          notes: 'T溝定盤にボルト固定された治具ベースプレート幅。',
        },
        {
          id: 'dim-actuator-gap',
          label: '上部ヘッド〜チャック間ストローク S',
          kind: 'linear',
          category: 'stroke',
          p1: { x: 0.493, y: 0.295 },
          p2: { x: 0.493, y: 0.432 },
          measuredMm: lin(0.493, 0.295, 0.493, 0.432),
          toleranceMm: 0.02,
          source: 'subpixel',
          notes: '上部油圧ロッド先端とチャック上端のクリアランス。',
        },
      ],
      assemblySteps: [
        {
          id: 'step-01',
          stepNo: 1,
          title: '治具ベースプレートのT溝清掃と基準面確認',
          detail: 'T溝定盤の切粉・油分を拭き取り、治具ベース4隅にM10ボルトを仮締めします。平行度を確認します。',
          tool: '六角レンチ 8mm・トルクレンチ・ウエス',
          torqueNm: '42 N·m（対角均等締め）',
          safetyNote: '重量物のため片手持ちを避け、指挟み防止手袋を着用。',
          completed: true,
          pin: { x: 0.285, y: 0.805 },
        },
        {
          id: 'step-02',
          stepNo: 2,
          title: 'チャック本体と油圧配管の接続・エア抜き',
          detail: '油圧供給ホース3本をロックし、低圧(0.5MPa)で3〜5回開閉してエアを抜きます。',
          tool: 'モンキーレンチ・油圧ゲージ・オイル吸収材',
          torqueNm: '25 N·m',
          safetyNote: '油圧解除状態と非常停止ボタン位置を事前確認。',
          completed: false,
          pin: { x: 0.625, y: 0.285 },
        },
        {
          id: 'step-03',
          stepNo: 3,
          title: '試験片の挿入・3爪把持と芯出し確認',
          detail: '段付き試験片を奥のストッパ面まで突き当てて挿入し、振れ0.005mm以下（目標0.001mm）を確認します。',
          tool: 'マイクロメータ・ピックテスタ',
          torqueNm: '油圧設定 2.8 MPa',
          safetyNote: 'チャック爪の隙間へ指を絶対に入れないこと。',
          completed: false,
          pin: { x: 0.499, y: 0.650 },
        },
        {
          id: 'step-04',
          stepNo: 4,
          title: '上部押圧ヘッドの原点復帰・クリアランス確認',
          detail: '低速ジョグ送りでロッドを下降させ、試験片中心ボアと軸芯が一致しているか確認します。',
          tool: '制御盤ジョグダイヤル・スキマゲージ',
          torqueNm: 'ロッドロックナット 35 N·m',
          safetyNote: '初回試験時は必ずアクリル安全カバーを閉じて実行。',
          completed: false,
          pin: { x: 0.493, y: 0.355 },
        },
      ],
      clearanceZones: [
        {
          id: 'zone-stroke',
          label: 'アクチュエータ鉛直ストローク域',
          zoneType: 'stroke',
          x: 0.42,
          y: 0.21,
          width: 0.15,
          height: 0.22,
          minClearanceMm: 42.0,
          riskLevel: 'caution',
          notes: '最大下降時にチャック上端と干渉しないようソフトリミットを設定。',
        },
        {
          id: 'zone-swing',
          label: '生爪交換・レンチ作業スイング域',
          zoneType: 'swing',
          x: 0.33,
          y: 0.44,
          width: 0.33,
          height: 0.33,
          minClearanceMm: 120.0,
          riskLevel: 'ok',
          notes: 'トルクレンチ回転半径220mmを確保。右下のブロックゲージは作業時に退避推奨。',
        },
        {
          id: 'zone-operator',
          label: '作業者・試験片前面アクセス動線',
          zoneType: 'operator',
          x: 0.22,
          y: 0.78,
          width: 0.56,
          height: 0.18,
          minClearanceMm: 600.0,
          riskLevel: 'ok',
          notes: '前面より両手で試験片を搬入・着脱する安全作業域。',
        },
        {
          id: 'zone-hose',
          label: '油圧ホース屈曲・干渉警戒域',
          zoneType: 'collision',
          x: 0.56,
          y: 0.23,
          width: 0.16,
          height: 0.28,
          minClearanceMm: 18.0,
          riskLevel: 'critical',
          notes: '最下点時に油圧ホースが柱ネジ部へ擦れるリスクあり。クランプで外側へ誘導。',
        },
      ],
      evaluation: {
        machineCategory: '2柱式 油圧サーボ精密万能試験機（横置きチャック保持構成）',
        testModes: [
          '圧縮・押抜き荷重試験（段付き軸の抜去力評価）',
          'チャック把持力・スリップ限界評価（油圧変動時の軸方向保持力）',
          '繰返し疲労・耐久サイクル試験（微小変位でのヒステリシス測定）',
          '偏心荷重に対する耐変形評価',
        ],
        axes: [
          'Z軸: ボールねじ＋油圧アクチュエータ（鉛直加圧・引張ストローク）',
          'チャック径方向: 3爪同期ラジアルクランプ',
        ],
        sensors: [
          'ロードセル（上部ヘッド内蔵・軸方向荷重検出）',
          '変位エンコーダ / リニアスケール',
          '油圧圧力トランスデューサ（チャック把持圧モニタ）',
        ],
        standards: [
          'JIS Z 2241（金属材料引張試験）',
          'JIS B 7721（引張・圧縮試験機検証）',
          'ISO 7500-1（静的単軸試験機の力検証）',
        ],
        specimenLimits: '丸棒・段付き中空軸 Ø8〜Ø68mm（推奨長 40〜220mm）',
        precisionWarning:
          'このサンプルは全体撮影画像（約0.30 mm/px）での初期推定です。±0.001 mm（1 μm）以内の保証はスマホ全景写真単独では光学的に不可です。対象部を1px ≤ 0.010mmまで接写するか、マイクロメータ／ピンゲージ実測値を「実測補正値」欄に入力して管理してください。',
        notes:
          '遠隔拠点へ撮影依頼する際は「正面から正対」「25mmブロックゲージを同一焦点面に配置」「明るい無影照明」の3条件を伝えると誤差を抑えられます。',
      },
      lastEngineUsed: '初期サンプル（25mm基準ゲージ校正済み）',
    };
  }

  function createEmptyProject() {
    return {
      id: 'proj-empty-' + Date.now(),
      name: '画像未登録（新規）',
      remoteSite: '未設定',
      updatedAt: new Date().toISOString(),
      mediaType: 'image',
      imageDataUrl: '',
      imageWidth: 1200,
      imageHeight: 900,
      summary: '写真・動画をアップロードすると解析・計測を開始できます。',
      contextNote: '',
      calibration: {
        calibrated: false,
        p1: { x: 0.2, y: 0.8 },
        p2: { x: 0.4, y: 0.8 },
        referenceLengthMm: 25.0,
        mmPerPx: 0.25,
        subPixelSnap: true,
        tiltErrorPct: 0.15,
        thermalDriftMm: 0.0005,
        referenceNote: '未校正',
      },
      chuck: {
        type: '',
        actuation: '',
        jawCount: 3,
        clampingRangeMm: '',
        strokeMm: '',
        grippingForceKn: '',
        repeatabilityMm: '',
        notes: '',
      },
      dimensions: [],
      assemblySteps: [],
      clearanceZones: [],
      evaluation: {
        machineCategory: '',
        testModes: [],
        axes: [],
        sensors: [],
        standards: [],
        specimenLimits: '',
        precisionWarning:
          '単一スマホ写真のみでは ±0.001 mm の絶対保証はできません。接写またはマイクロメータ等の実測確認を併用してください。',
        notes: '',
      },
      lastEngineUsed: '未解析',
    };
  }

  function loadProjects() {
    try {
      const raw = localStorage.getItem(PROJECTS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          let migrated = false;
          parsed.forEach((p) => {
            if (p && typeof p.imageDataUrl === 'string' && p.imageDataUrl.includes('remote_testing_machine_chuck_1797934859880.jpg')) {
              p.imageDataUrl = SAMPLE_IMAGE_URL;
              migrated = true;
            }
          });
          if (migrated) saveProjects(parsed);
          return parsed;
        }
      }
    } catch (_) {
      // ignore
    }
    const sample = createSampleProject();
    saveProjects([sample]);
    return [sample];
  }

  function saveProjects(list) {
    try {
      localStorage.setItem(PROJECTS_KEY, JSON.stringify(list));
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err && err.name === 'QuotaExceededError'
            ? 'localStorage 容量上限に達しました。不要な画像を削除してください。'
            : 'localStorage への保存に失敗しました。',
      };
    }
  }

  function loadActiveProjectId(list) {
    try {
      const saved = localStorage.getItem(ACTIVE_ID_KEY);
      if (saved && list.some((p) => p.id === saved)) return saved;
    } catch (_) {
      // ignore
    }
    return list[0].id;
  }

  function saveActiveProjectId(id) {
    try {
      localStorage.setItem(ACTIVE_ID_KEY, id);
    } catch (_) {
      // ignore
    }
  }

  function loadAiConfig() {
    try {
      const raw = localStorage.getItem(AI_CONFIG_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const mode =
          parsed.mode === 'custom-api' || parsed.mode === 'manual-paste' || parsed.mode === 'local-cv'
            ? parsed.mode
            : 'local-cv';
        return Object.assign({}, DEFAULT_AI_CONFIG, parsed, { mode });
      }
    } catch (_) {
      // ignore
    }
    return Object.assign({}, DEFAULT_AI_CONFIG);
  }

  function saveAiConfig(cfg) {
    try {
      localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(cfg));
    } catch (_) {
      // ignore
    }
  }

  function getLocalStorageUsage() {
    let used = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k) used += (k.length + (localStorage.getItem(k) || '').length) * 2;
      }
    } catch (_) {
      // ignore
    }
    const quota = 5 * 1024 * 1024;
    return { usedBytes: used, quotaBytes: quota, percent: Math.min(100, Math.round((used / quota) * 1000) / 10) };
  }

  /* ---------------------------------------------------------------
   * Export & External AI Helpers
   * --------------------------------------------------------------- */
  function downloadTextFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function exportDimensionsCsv(project) {
    const headers = ['ID', '名称', '種別', '区分', '画像算出値(mm/deg)', '実測補正値(mm)', '目標公差(±mm)', '取得元', '備考'];
    const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const rows = project.dimensions.map((d) =>
      [
        d.id,
        d.label,
        d.kind,
        d.category,
        Number(d.measuredMm).toFixed(3),
        d.manualOverrideMm != null ? Number(d.manualOverrideMm).toFixed(3) : '',
        Number(d.toleranceMm).toFixed(3),
        d.source,
        d.notes,
      ]
        .map(esc)
        .join(',')
    );
    const csv = '\uFEFF' + [headers.map(esc).join(','), ...rows].join('\n');
    downloadTextFile(project.name.replace(/\s+/g, '_') + '_dimensions.csv', csv, 'text/csv;charset=utf-8');
  }

  function exportCadBlueprintSvg(project) {
    const w = 1000;
    const h = Math.round((project.imageHeight / Math.max(1, project.imageWidth)) * w);
    const escXml = (s) =>
      String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const lines = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + (h + 84) + '" width="' + w + '" height="' + (h + 84) + '" font-family="monospace">',
      '<rect x="0" y="0" width="' + w + '" height="' + (h + 84) + '" fill="#0e1318"/>',
    ];
    for (let gx = 0; gx <= w; gx += 50) lines.push('<line x1="' + gx + '" y1="0" x2="' + gx + '" y2="' + h + '" stroke="#1e293b" stroke-width="1"/>');
    for (let gy = 0; gy <= h; gy += 50) lines.push('<line x1="0" y1="' + gy + '" x2="' + w + '" y2="' + gy + '" stroke="#1e293b" stroke-width="1"/>');

    project.clearanceZones.forEach((z) => {
      const color = z.riskLevel === 'critical' ? '#ef4444' : z.riskLevel === 'caution' ? '#f59e0b' : '#10b981';
      lines.push(
        '<rect x="' + (z.x * w).toFixed(1) + '" y="' + (z.y * h).toFixed(1) + '" width="' + (z.width * w).toFixed(1) + '" height="' + (z.height * h).toFixed(1) + '" fill="' + color + '" fill-opacity="0.12" stroke="' + color + '" stroke-dasharray="6 4" stroke-width="1.5"/>'
      );
      lines.push(
        '<text x="' + (z.x * w + 6).toFixed(1) + '" y="' + (z.y * h + 16).toFixed(1) + '" fill="' + color + '" font-size="11">' + escXml(z.label) + ' (' + z.minClearanceMm + 'mm)</text>'
      );
    });

    project.dimensions.forEach((d) => {
      const x1 = d.p1.x * w, y1 = d.p1.y * h, x2 = d.p2.x * w, y2 = d.p2.y * h;
      const val = d.manualOverrideMm != null ? d.manualOverrideMm : d.measuredMm;
      const stroke = d.kind === 'reference' ? '#10b981' : d.kind === 'circle' ? '#22d3ee' : d.kind === 'angle' ? '#facc15' : '#60a5fa';
      if (d.kind === 'circle') {
        const r = Math.hypot(x2 - x1, y2 - y1);
        lines.push('<circle cx="' + x1.toFixed(1) + '" cy="' + y1.toFixed(1) + '" r="' + r.toFixed(1) + '" fill="none" stroke="' + stroke + '" stroke-width="2"/>');
        lines.push('<text x="' + x1.toFixed(1) + '" y="' + (y1 - r - 6).toFixed(1) + '" text-anchor="middle" fill="' + stroke + '" font-size="12">Ø' + Number(val).toFixed(3) + ' ' + escXml(d.label) + '</text>');
      } else {
        lines.push('<line x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '" stroke="' + stroke + '" stroke-width="2"/>');
        lines.push('<text x="' + ((x1 + x2) / 2).toFixed(1) + '" y="' + ((y1 + y2) / 2 - 8).toFixed(1) + '" text-anchor="middle" fill="' + stroke + '" font-size="12">' + Number(val).toFixed(3) + (d.kind === 'angle' ? '° ' : 'mm ') + escXml(d.label) + '</text>');
      }
    });

    project.assemblySteps.forEach((s) => {
      if (!s.pin) return;
      const px = s.pin.x * w, py = s.pin.y * h;
      lines.push('<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="12" fill="#1d4ed8" stroke="#ffffff" stroke-width="1.5"/>');
      lines.push('<text x="' + px.toFixed(1) + '" y="' + (py + 4).toFixed(1) + '" text-anchor="middle" fill="#ffffff" font-size="11" font-weight="bold">' + String(s.stepNo).padStart(2, '0') + '</text>');
    });

    lines.push('<rect x="12" y="' + (h + 10) + '" width="' + (w - 24) + '" height="64" fill="#161f28" stroke="#334155" stroke-width="1"/>');
    lines.push('<text x="24" y="' + (h + 34) + '" fill="#f8fafc" font-size="15" font-weight="bold">' + escXml(project.name) + '</text>');
    lines.push('<text x="24" y="' + (h + 56) + '" fill="#94a3b8" font-size="12">拠点: ' + escXml(project.remoteSite) + ' / 校正: ' + (project.calibration.calibrated ? '1px=' + project.calibration.mmPerPx.toFixed(5) + 'mm' : '未校正') + '</text>');
    lines.push('</svg>');
    downloadTextFile(project.name.replace(/\s+/g, '_') + '_blueprint.svg', lines.join('\n'), 'image/svg+xml;charset=utf-8');
  }

  function compressImageFile(file, maxDim, quality) {
    const objectUrl = URL.createObjectURL(file);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const sc = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || 800) * sc));
        const h = Math.max(1, Math.round((img.naturalHeight || 600) * sc));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(objectUrl);
        resolve({ dataUrl: c.toDataURL('image/jpeg', quality), width: w, height: h });
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('画像の読み込みに失敗しました。'));
      };
      img.src = objectUrl;
    });
  }

  function imageSrcToBase64(src, maxDim) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      if (window.location.protocol !== 'file:' && /^https?:/i.test(src)) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => {
        const sc = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || 800) * sc));
        const h = Math.max(1, Math.round((img.naturalHeight || 600) * sc));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        try {
          const dataUrl = c.toDataURL('image/jpeg', 0.85);
          const idx = dataUrl.indexOf(',');
          resolve({ base64: idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl, mimeType: 'image/jpeg' });
        } catch (_) {
          reject(new Error('ローカルファイル直接起動時はブラウザ制限でサンプル画像をAPI送信できません。写真を開き直して実行してください。'));
        }
      };
      img.onerror = () => reject(new Error('解析用画像の変換に失敗しました。'));
      img.src = src;
    });
  }

  function buildPrompt(project) {
    const calLine = project.calibration.calibrated
      ? '校正済みスケール: 1px = ' + project.calibration.mmPerPx.toFixed(6) + ' mm（' + project.imageWidth + '×' + project.imageHeight + 'px、基準=' + project.calibration.referenceLengthMm + 'mm）'
      : '未校正（' + project.imageWidth + '×' + project.imageHeight + 'px）';
    return (
      '以下の遠隔試験機の写真を精密機械設計エンジニアとして解析し、次のJSON形式のみを出力してください。\n' +
      calLine + '\n補足メモ: ' + (project.contextNote || 'なし') +
      '\n座標(x1,y1,x2,y2,pinX,pinY,x,y,width,height)は0.0〜1.0の正規化比率。\n' +
      '{\n' +
      '  "machineTitle": "試験機名称",\n  "summary": "構造・機能の要約",\n' +
      '  "chuck": {"type":"","actuation":"","jawCount":3,"clampingRangeMm":"","strokeMm":"","grippingForceKn":"","repeatabilityMm":"","notes":""},\n' +
      '  "dimensions": [{"label":"","kind":"linear","category":"fixture","x1":0.4,"y1":0.5,"x2":0.6,"y2":0.5,"estimatedMm":50,"toleranceMm":0.001,"notes":""}],\n' +
      '  "assemblySteps": [{"stepNo":1,"title":"","detail":"","tool":"","torqueNm":"","safetyNote":"","pinX":0.5,"pinY":0.5}],\n' +
      '  "clearanceZones": [{"label":"","zoneType":"operator","x":0.3,"y":0.3,"width":0.2,"height":0.2,"minClearanceMm":50,"riskLevel":"ok","notes":""}],\n' +
      '  "evaluation": {"machineCategory":"","testModes":[],"axes":[],"sensors":[],"standards":[],"specimenLimits":"","precisionWarning":"","notes":""}\n}'
    );
  }

  function extractJson(text) {
    const trimmed = String(text || '').trim();
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1].trim() : trimmed;
    const s = body.indexOf('{');
    const e = body.lastIndexOf('}');
    if (s === -1 || e === -1 || e <= s) throw new Error('JSONオブジェクトが見つかりません。');
    return JSON.parse(body.slice(s, e + 1));
  }

  function applyAiPayload(project, payload, engineLabel) {
    const ts = Date.now();
    const c01 = (v, fb) => {
      const n = typeof v === 'number' && isFinite(v) ? v : fb;
      return Math.max(0, Math.min(1, n));
    };
    const next = JSON.parse(JSON.stringify(project));
    if (payload.machineTitle) next.name = String(payload.machineTitle).trim();
    if (payload.summary) next.summary = String(payload.summary).trim();
    if (payload.chuck && typeof payload.chuck === 'object') Object.assign(next.chuck, payload.chuck);
    if (Array.isArray(payload.dimensions)) {
      const keptRef = next.dimensions.filter((d) => d.kind === 'reference');
      const mapped = payload.dimensions.slice(0, 24).map((d, i) => ({
        id: 'ai-dim-' + ts + '-' + i,
        label: String(d.label || 'AI寸法 #' + (i + 1)),
        kind: d.kind === 'circle' ? 'circle' : d.kind === 'reference' ? 'reference' : 'linear',
        category: d.category || 'fixture',
        p1: { x: c01(d.x1, 0.4), y: c01(d.y1, 0.5) },
        p2: { x: c01(d.x2, 0.6), y: c01(d.y2, 0.5) },
        measuredMm: typeof d.estimatedMm === 'number' && isFinite(d.estimatedMm) ? Number(d.estimatedMm.toFixed(3)) : 10,
        toleranceMm: typeof d.toleranceMm === 'number' && d.toleranceMm > 0 ? d.toleranceMm : 0.001,
        source: 'ai',
        notes: String(d.notes || ''),
      }));
      next.dimensions = keptRef.concat(mapped.filter((d) => d.kind !== 'reference'));
    }
    if (Array.isArray(payload.assemblySteps)) {
      next.assemblySteps = payload.assemblySteps.slice(0, 16).map((s, i) => ({
        id: 'ai-step-' + ts + '-' + i,
        stepNo: typeof s.stepNo === 'number' ? s.stepNo : i + 1,
        title: String(s.title || '工程 ' + (i + 1)),
        detail: String(s.detail || ''),
        tool: String(s.tool || ''),
        torqueNm: String(s.torqueNm || ''),
        safetyNote: String(s.safetyNote || ''),
        completed: false,
        pin: typeof s.pinX === 'number' && typeof s.pinY === 'number' ? { x: c01(s.pinX, 0.5), y: c01(s.pinY, 0.5) } : undefined,
      }));
    }
    if (Array.isArray(payload.clearanceZones)) {
      next.clearanceZones = payload.clearanceZones.slice(0, 12).map((z, i) => ({
        id: 'ai-zone-' + ts + '-' + i,
        label: String(z.label || '動線枠 #' + (i + 1)),
        zoneType: ZONE_TYPE_LABELS[z.zoneType] ? z.zoneType : 'operator',
        x: c01(z.x, 0.2),
        y: c01(z.y, 0.2),
        width: Math.max(0.05, Math.min(0.95, typeof z.width === 'number' ? z.width : 0.25)),
        height: Math.max(0.05, Math.min(0.95, typeof z.height === 'number' ? z.height : 0.2)),
        minClearanceMm: typeof z.minClearanceMm === 'number' ? z.minClearanceMm : 50,
        riskLevel: z.riskLevel === 'critical' || z.riskLevel === 'ok' ? z.riskLevel : 'caution',
        notes: String(z.notes || ''),
      }));
    }
    if (payload.evaluation && typeof payload.evaluation === 'object') {
      Object.assign(next.evaluation, payload.evaluation);
    }
    next.updatedAt = new Date().toISOString();
    next.lastEngineUsed = engineLabel;
    return next;
  }

  async function runCustomApi(project, cfg) {
    const endpoint = String(cfg.customEndpoint || '').trim();
    if (!endpoint) throw new Error('エンドポイントURLを入力してください。');
    const u = new URL(endpoint);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('URLは https:// または http:// のみ指定できます。');
    const prompt = buildPrompt(project);
    const img = await imageSrcToBase64(project.imageDataUrl, 1024);

    if (cfg.customProvider === 'gemini') {
      const target = cfg.customApiKey
        ? endpoint + (endpoint.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(cfg.customApiKey)
        : endpoint;
      const parts = [{ text: prompt }];
      if (cfg.sendImageToCustomApi) parts.unshift({ inline_data: { mime_type: img.mimeType, data: img.base64 } });
      const res = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data.error && data.error.message) || 'Gemini APIエラー (' + res.status + ')');
      return extractJson(data.candidates[0].content.parts[0].text);
    }

    if (cfg.customProvider === 'anthropic') {
      const content = [];
      if (cfg.sendImageToCustomApi) content.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.base64 } });
      content.push({ type: 'text', text: prompt });
      const headers = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' };
      if (cfg.customApiKey) headers['x-api-key'] = cfg.customApiKey;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: cfg.customModel || 'claude-3-5-sonnet-latest', max_tokens: 3000, messages: [{ role: 'user', content }] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data.error && data.error.message) || 'Anthropic APIエラー (' + res.status + ')');
      return extractJson(data.content[0].text);
    }

    const userContent = [{ type: 'text', text: prompt }];
    if (cfg.sendImageToCustomApi) userContent.push({ type: 'image_url', image_url: { url: 'data:' + img.mimeType + ';base64,' + img.base64 } });
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.customApiKey) headers.Authorization = 'Bearer ' + cfg.customApiKey;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: cfg.customModel || 'gpt-4o-mini', messages: [{ role: 'user', content: userContent }] }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error && data.error.message) || 'カスタムAPIエラー (' + res.status + ')');
    return extractJson(data.choices[0].message.content);
  }

  /* ---------------------------------------------------------------
   * Safe DOM Helpers
   * --------------------------------------------------------------- */
  function el(tag, attrs) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'value') node.value = v;
        else if (k === 'checked') node.checked = Boolean(v);
        else if (k === 'disabled') node.disabled = Boolean(v);
        else if (k === 'style') node.setAttribute('style', v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, String(v));
      }
    }
    for (let i = 2; i < arguments.length; i++) {
      const child = arguments[i];
      if (child == null || child === false) continue;
      if (Array.isArray(child)) {
        child.forEach((c) => {
          if (c != null && c !== false) node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
        });
      } else {
        node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
      }
    }
    return node;
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        if (attrs[k] != null) node.setAttribute(k, String(attrs[k]));
      }
    }
    if (text != null) node.textContent = String(text);
    return node;
  }

  /* ---------------------------------------------------------------
   * Application State
   * --------------------------------------------------------------- */
  const state = {
    projects: loadProjects(),
    activeProjectId: '',
    aiConfig: loadAiConfig(),
    activeTab: 'cad',
    activeTool: 'select',
    selectedId: null,
    isAnalyzing: false,
    confirmDeleteToolbar: false,
    confirmClearAll: false,
    zoom: 1,
    pan: { x: 0, y: 0 },
    showGrid: true,
    showEdges: false,
    wireframeOnly: false,
    edgeThreshold: 56,
    showDims: true,
    showPins: true,
    showZones: true,
    rightOpen: true,
    mobileDrawer: 'dims',
    draftPoints: [],
    hoverNorm: null,
    hoverRawNorm: null,
    snapStrength: 0,
    isSnapped: false,
    pendingCal: null,
    calInputMm: '25',
    videoFile: null,
    videoUrl: null,
    imgEl: null,
    imgError: false,
    sampleCanvas: null,
    edgeCanvasData: null,
    pasteJson: '',
    toastTimer: null,
  };
  state.activeProjectId = loadActiveProjectId(state.projects);

  // Live DOM refs for CAD stage (avoid full re-render on mouse move)
  let cadRefs = null;
  let dragState = null;

  function activeProject() {
    return state.projects.find((p) => p.id === state.activeProjectId) || state.projects[0];
  }

  function saveAll() {
    const res = saveProjects(state.projects);
    if (!res.ok && res.error) notify(res.error, true);
    saveActiveProjectId(state.activeProjectId);
    saveAiConfig(state.aiConfig);
  }

  function updateProject(fn) {
    const id = activeProject().id;
    state.projects = state.projects.map((p) => (p.id === id ? fn(p) : p));
    saveAll();
  }

  function engineLabel() {
    if (state.aiConfig.mode === 'local-cv') return 'ローカルCV画像解析 (オフライン)';
    if (state.aiConfig.mode === 'custom-api')
      return '外部API (' + state.aiConfig.customProvider + ' / ' + (state.aiConfig.customModel || 'カスタム') + ')';
    return '手動JSON貼付ブリッジ';
  }

  function notify(msg, isError) {
    const bar = document.getElementById('toastBar');
    const txt = document.getElementById('toastText');
    if (!bar || !txt) return;
    txt.textContent = msg;
    bar.className = 'toast' + (isError ? ' is-error' : '');
    bar.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      bar.hidden = true;
    }, 5000);
  }

  function loadActiveImage(onDone) {
    const p = activeProject();
    state.imgError = false;
    state.edgeCanvasData = null;
    if (!p.imageDataUrl) {
      state.imgEl = null;
      state.sampleCanvas = null;
      if (onDone) onDone();
      return;
    }
    const img = new Image();
    if (window.location.protocol !== 'file:' && /^https?:/i.test(p.imageDataUrl)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      state.imgEl = img;
      const off = document.createElement('canvas');
      const maxS = 1280;
      const sc = Math.min(1, maxS / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      off.width = Math.max(1, Math.round((img.naturalWidth || 800) * sc));
      off.height = Math.max(1, Math.round((img.naturalHeight || 600) * sc));
      off.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, off.width, off.height);
      state.sampleCanvas = off;
      if (state.showEdges) state.edgeCanvasData = buildEdgeOverlayCanvas(img, state.edgeThreshold);
      if (onDone) onDone();
    };
    img.onerror = () => {
      state.imgError = true;
      state.imgEl = null;
      if (onDone) onDone();
    };
    img.src = p.imageDataUrl;
  }

  /* ---------------------------------------------------------------
   * Header & Toolbar Rendering
   * --------------------------------------------------------------- */
  function renderChrome() {
    document.querySelectorAll('.nav-tab, .mobile-tab').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-tab') === state.activeTab);
    });

    const runBtn = document.getElementById('btnRunAnalysis');
    if (runBtn) {
      runBtn.disabled = state.isAnalyzing;
      runBtn.textContent = state.isAnalyzing ? '解析中...' : '解析実行';
    }

    const sel = document.getElementById('projectSelect');
    if (sel) {
      sel.innerHTML = '';
      state.projects.forEach((p) => {
        sel.appendChild(el('option', { value: p.id, text: p.name }));
      });
      sel.value = activeProject().id;
    }

    const siteMeta = document.getElementById('siteMeta');
    if (siteMeta) siteMeta.textContent = activeProject().remoteSite + ' · 自動保存: localStorage';

    const delWrap = document.getElementById('deleteToolbarWrap');
    if (delWrap) {
      delWrap.innerHTML = '';
      if (!state.confirmDeleteToolbar) {
        delWrap.appendChild(
          el('button', {
            type: 'button',
            class: 'btn btn-danger-outline btn-sm',
            text: '削除',
            title: '表示中の画像・プロジェクトを削除',
            onclick: () => {
              state.confirmDeleteToolbar = true;
              renderChrome();
            },
          })
        );
      } else {
        delWrap.appendChild(
          el('button', {
            type: 'button',
            class: 'btn btn-danger btn-sm',
            text: '削除実行',
            onclick: () => deleteProject(activeProject().id),
          })
        );
        delWrap.appendChild(
          el('button', {
            type: 'button',
            class: 'btn btn-outline btn-sm',
            text: '取消',
            onclick: () => {
              state.confirmDeleteToolbar = false;
              renderChrome();
            },
          })
        );
      }
    }
  }

  function deleteProject(id) {
    state.confirmDeleteToolbar = false;
    const rem = state.projects.filter((p) => p.id !== id);
    if (rem.length === 0) {
      const blank = createEmptyProject();
      state.projects = [blank];
      state.activeProjectId = blank.id;
    } else {
      state.projects = rem;
      if (state.activeProjectId === id) state.activeProjectId = rem[0].id;
    }
    state.selectedId = null;
    state.draftPoints = [];
    state.pendingCal = null;
    clearVideo();
    saveAll();
    loadActiveImage(() => render());
    notify('画像とプロジェクトを localStorage から削除しました。', false);
  }

  function clearVideo() {
    if (state.videoUrl) {
      URL.revokeObjectURL(state.videoUrl);
      state.videoUrl = null;
    }
    state.videoFile = null;
  }

  /* ---------------------------------------------------------------
   * CAD Workspace View
   * --------------------------------------------------------------- */
  function getStageGeometry() {
    const p = activeProject();
    const aspect = p.imageWidth / Math.max(1, p.imageHeight);
    const baseW = 900;
    const baseH = Math.round(baseW / aspect);
    return { baseW, baseH };
  }

  function clientToNorm(clientX, clientY) {
    if (!cadRefs || !cadRefs.viewport) return null;
    const rect = cadRefs.viewport.getBoundingClientRect();
    const { baseW, baseH } = getStageGeometry();
    const lx = (clientX - rect.left - rect.width / 2 - state.pan.x) / state.zoom + baseW / 2;
    const ly = (clientY - rect.top - rect.height / 2 - state.pan.y) / state.zoom + baseH / 2;
    const nx = lx / baseW;
    const ny = ly / baseH;
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return null;
    return { x: nx, y: ny };
  }

  function updateCadOverlayLive() {
    if (!cadRefs) return;
    const p = activeProject();
    const { baseW, baseH } = getStageGeometry();

    cadRefs.transform.style.width = baseW + 'px';
    cadRefs.transform.style.height = baseH + 'px';
    cadRefs.transform.style.transform =
      'translate(-50%, -50%) translate(' + state.pan.x + 'px, ' + state.pan.y + 'px) scale(' + state.zoom + ')';

    // HUD
    const mmPerPx = p.calibration.calibrated ? p.calibration.mmPerPx : 0.25;
    cadRefs.hudCoords.textContent = state.hoverNorm
      ? 'X: ' + (state.hoverNorm.x * p.imageWidth * mmPerPx).toFixed(3) + '  Y: ' + (state.hoverNorm.y * p.imageHeight * mmPerPx).toFixed(3) + ' mm'
      : 'X: ---  Y: --- mm';
    cadRefs.hudZoom.textContent = '拡大 ' + Math.round(state.zoom * 100) + '%';
    cadRefs.hudSnap.textContent = state.isSnapped ? '● エッジ捕捉 ' + state.snapStrength : '';

    // SVG overlay
    const svg = cadRefs.svg;
    svg.setAttribute('viewBox', '0 0 ' + baseW + ' ' + baseH);
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    if (state.showZones) {
      p.clearanceZones.forEach((zone) => {
        const isSel = state.selectedId === zone.id;
        const stroke = zone.riskLevel === 'critical' ? '#ef4444' : zone.riskLevel === 'caution' ? '#f59e0b' : '#10b981';
        const rx = zone.x * baseW;
        const ry = zone.y * baseH;
        const g = svgEl('g', { style: 'cursor:move' });
        g.appendChild(
          svgEl('rect', {
            x: rx,
            y: ry,
            width: zone.width * baseW,
            height: zone.height * baseH,
            fill: stroke,
            'fill-opacity': isSel ? 0.22 : 0.11,
            stroke,
            'stroke-width': (isSel ? 2.5 : 1.5) / Math.max(0.5, state.zoom),
            'stroke-dasharray': '6 4',
          })
        );
        g.appendChild(
          svgEl('rect', {
            x: rx,
            y: Math.max(0, ry - 18),
            width: Math.min(260, Math.max(96, zone.label.length * 10 + 46)),
            height: 18,
            fill: '#0e1318',
            'fill-opacity': 0.88,
            stroke,
            'stroke-width': 0.8,
          })
        );
        g.appendChild(
          svgEl(
            'text',
            {
              x: rx + 5,
              y: Math.max(12, ry - 5),
              fill: stroke,
              'font-size': 10.5,
              'font-weight': 600,
            },
            zone.label + ' · ' + zone.minClearanceMm + 'mm'
          )
        );
        g.addEventListener('mousedown', (e) => {
          if (state.activeTool !== 'select') return;
          e.stopPropagation();
          state.selectedId = zone.id;
          dragState = { kind: 'zone', id: zone.id, startX: e.clientX, startY: e.clientY, origX: zone.x, origY: zone.y };
          renderRightInspector();
          updateCadOverlayLive();
        });
        svg.appendChild(g);
      });
    }

    if (state.showDims) {
      p.dimensions.forEach((d) => {
        const isSel = state.selectedId === d.id;
        const x1 = d.p1.x * baseW, y1 = d.p1.y * baseH, x2 = d.p2.x * baseW, y2 = d.p2.y * baseH;
        const val = d.manualOverrideMm != null ? d.manualOverrideMm : d.measuredMm;
        const stroke = d.kind === 'reference' ? '#10b981' : d.kind === 'circle' ? '#22d3ee' : d.kind === 'angle' ? '#facc15' : '#60a5fa';
        const sw = (isSel ? 3 : 1.7) / Math.max(0.5, Math.sqrt(state.zoom));
        const g = svgEl('g', { style: 'cursor:pointer' });

        if (d.kind === 'circle') {
          const r = Math.hypot(x2 - x1, y2 - y1);
          g.appendChild(svgEl('circle', { cx: x1, cy: y1, r, fill: stroke, 'fill-opacity': isSel ? 0.1 : 0.02, stroke, 'stroke-width': sw }));
          g.appendChild(svgEl('line', { x1: x1 - 7, y1, x2: x1 + 7, y2: y1, stroke, 'stroke-width': 1.1 }));
          g.appendChild(svgEl('line', { x1, y1: y1 - 7, x2: x1, y2: y1 + 7, stroke, 'stroke-width': 1.1 }));
          g.appendChild(svgEl('line', { x1, y1, x2, y2, stroke, 'stroke-width': 1, 'stroke-dasharray': '3 3' }));
          g.appendChild(svgEl('rect', { x: x1 - 54, y: y1 - r - 22, width: 108, height: 18, rx: 2, fill: '#0e1318', 'fill-opacity': 0.92, stroke, 'stroke-width': isSel ? 1.5 : 0.9 }));
          g.appendChild(svgEl('text', { x: x1, y: y1 - r - 9, 'text-anchor': 'middle', fill: stroke, 'font-size': 10.5, 'font-family': 'IBM Plex Mono, monospace', 'font-weight': 600 }, 'Ø' + Number(val).toFixed(3) + ' mm'));
        } else if (d.kind === 'angle' && d.p3) {
          const x3 = d.p3.x * baseW, y3 = d.p3.y * baseH;
          g.appendChild(svgEl('line', { x1: x2, y1: y2, x2: x1, y2: y1, stroke, 'stroke-width': sw }));
          g.appendChild(svgEl('line', { x1: x2, y1: y2, x2: x3, y2: y3, stroke, 'stroke-width': sw }));
          g.appendChild(svgEl('circle', { cx: x2, cy: y2, r: 4, fill: stroke }));
          g.appendChild(svgEl('rect', { x: x2 - 34, y: y2 - 26, width: 68, height: 18, rx: 2, fill: '#0e1318', 'fill-opacity': 0.92, stroke, 'stroke-width': 1 }));
          g.appendChild(svgEl('text', { x: x2, y: y2 - 13, 'text-anchor': 'middle', fill: stroke, 'font-size': 11, 'font-family': 'IBM Plex Mono, monospace', 'font-weight': 600 }, Number(val).toFixed(1) + '°'));
        } else {
          const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
          g.appendChild(svgEl('line', { x1, y1, x2, y2, stroke, 'stroke-width': sw }));
          g.appendChild(svgEl('circle', { cx: x1, cy: y1, r: isSel ? 4.5 : 3.2, fill: stroke }));
          g.appendChild(svgEl('circle', { cx: x2, cy: y2, r: isSel ? 4.5 : 3.2, fill: stroke }));
          g.appendChild(svgEl('rect', { x: mx - 48, y: my - 23, width: 96, height: 18, rx: 2, fill: '#0e1318', 'fill-opacity': 0.92, stroke, 'stroke-width': isSel ? 1.5 : 0.9 }));
          g.appendChild(svgEl('text', { x: mx, y: my - 10, 'text-anchor': 'middle', fill: stroke, 'font-size': 10.5, 'font-family': 'IBM Plex Mono, monospace', 'font-weight': 600 }, Number(val).toFixed(3) + ' mm'));
        }

        g.addEventListener('mousedown', (e) => {
          if (state.activeTool !== 'select') return;
          e.stopPropagation();
          state.selectedId = d.id;
          renderRightInspector();
          updateCadOverlayLive();
        });
        svg.appendChild(g);
      });
    }

    if (state.showPins) {
      p.assemblySteps.forEach((step) => {
        if (!step.pin) return;
        const px = step.pin.x * baseW, py = step.pin.y * baseH;
        const isSel = state.selectedId === step.id;
        const g = svgEl('g', { style: 'cursor:move' });
        g.appendChild(svgEl('circle', { cx: px, cy: py, r: isSel ? 14 : 11.5, fill: step.completed ? '#059669' : '#1d4ed8', stroke: '#ffffff', 'stroke-width': isSel ? 2.5 : 1.5 }));
        g.appendChild(svgEl('text', { x: px, y: py + 4, 'text-anchor': 'middle', fill: '#ffffff', 'font-size': 10.5, 'font-family': 'IBM Plex Mono, monospace', 'font-weight': 700 }, String(step.stepNo).padStart(2, '0')));
        g.addEventListener('mousedown', (e) => {
          if (state.activeTool !== 'select') return;
          e.stopPropagation();
          state.selectedId = step.id;
          dragState = { kind: 'pin', id: step.id, startX: e.clientX, startY: e.clientY, origX: step.pin.x, origY: step.pin.y };
          renderRightInspector();
          updateCadOverlayLive();
        });
        svg.appendChild(g);
      });
    }

    // Active draft preview
    if (state.draftPoints.length > 0 && state.hoverNorm) {
      const a = state.draftPoints[0];
      const b = state.hoverNorm;
      if (state.activeTool === 'circle') {
        svg.appendChild(svgEl('circle', {
          cx: a.x * baseW,
          cy: a.y * baseH,
          r: Math.hypot((b.x - a.x) * baseW, (b.y - a.y) * baseH),
          fill: '#22d3ee', 'fill-opacity': 0.08, stroke: '#22d3ee', 'stroke-width': 1.6, 'stroke-dasharray': '4 3',
        }));
      } else if (state.activeTool === 'clearance') {
        svg.appendChild(svgEl('rect', {
          x: Math.min(a.x, b.x) * baseW,
          y: Math.min(a.y, b.y) * baseH,
          width: Math.abs(b.x - a.x) * baseW,
          height: Math.abs(b.y - a.y) * baseH,
          fill: '#f59e0b', 'fill-opacity': 0.14, stroke: '#f59e0b', 'stroke-width': 1.6, 'stroke-dasharray': '5 3',
        }));
      } else {
        const pMid = state.draftPoints[1] || b;
        svg.appendChild(svgEl('line', {
          x1: a.x * baseW, y1: a.y * baseH, x2: pMid.x * baseW, y2: pMid.y * baseH,
          stroke: state.activeTool === 'calibrate' ? '#10b981' : '#60a5fa', 'stroke-width': 1.8, 'stroke-dasharray': '4 3',
        }));
        if (state.draftPoints[1]) {
          svg.appendChild(svgEl('line', {
            x1: state.draftPoints[1].x * baseW, y1: state.draftPoints[1].y * baseH, x2: b.x * baseW, y2: b.y * baseH,
            stroke: '#facc15', 'stroke-width': 1.8, 'stroke-dasharray': '4 3',
          }));
        }
      }
    }

    // Cursor snap marker
    if (state.hoverNorm && state.activeTool !== 'select') {
      svg.appendChild(svgEl('circle', {
        cx: state.hoverNorm.x * baseW, cy: state.hoverNorm.y * baseH, r: state.isSnapped ? 5.5 : 3.5,
        fill: 'none', stroke: state.isSnapped ? '#10b981' : '#e2e8f0', 'stroke-width': 1.2,
      }));
    }

    // 8x Loupe
    const showLoupe = state.activeTool !== 'select' && state.hoverNorm && state.sampleCanvas;
    cadRefs.loupeWrap.classList.toggle('is-hidden', !showLoupe);
    if (showLoupe) {
      const lCtx = cadRefs.loupeCanvas.getContext('2d');
      const lw = cadRefs.loupeCanvas.width;
      const lh = cadRefs.loupeCanvas.height;
      lCtx.fillStyle = '#0e1318';
      lCtx.fillRect(0, 0, lw, lh);
      const span = 28;
      lCtx.imageSmoothingEnabled = false;
      lCtx.drawImage(
        state.sampleCanvas,
        state.hoverNorm.x * state.sampleCanvas.width - span / 2,
        state.hoverNorm.y * state.sampleCanvas.height - span / 2,
        span, span, 0, 0, lw, lh
      );
      lCtx.strokeStyle = state.isSnapped ? '#22d3ee' : '#f8fafc';
      lCtx.lineWidth = 1;
      lCtx.beginPath();
      lCtx.moveTo(lw / 2, 0); lCtx.lineTo(lw / 2, lh);
      lCtx.moveTo(0, lh / 2); lCtx.lineTo(lw, lh / 2);
      lCtx.stroke();
      cadRefs.loupeMode.textContent = state.isSnapped ? 'SUB-PX' : 'MANUAL';
    }
  }

  function renderRightInspector() {
    if (!cadRefs || !cadRefs.rightPanel) return;
    const panel = cadRefs.rightPanel;
    panel.innerHTML = '';
    panel.classList.toggle('is-hidden', !state.rightOpen);
    if (!state.rightOpen) return;

    const p = activeProject();
    const selDim = p.dimensions.find((d) => d.id === state.selectedId);
    const selZone = p.clearanceZones.find((z) => z.id === state.selectedId);
    const selStep = p.assemblySteps.find((s) => s.id === state.selectedId);

    if (selDim || selZone || selStep) {
      const box = el('div', { class: 'panel-section is-selected' });
      box.appendChild(
        el('div', { class: 'panel-title-row' },
          el('h2', { class: 'panel-title', style: 'color:#1e3a8a', text: selDim ? '選択中の寸法を編集' : selZone ? '選択中の動線・干渉枠' : '選択中の組付手順ピン' }),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            style: 'color:#dc2626',
            text: '削除',
            onclick: () => {
              updateProject((prev) => ({
                ...prev,
                updatedAt: new Date().toISOString(),
                dimensions: prev.dimensions.filter((d) => d.id !== state.selectedId),
                clearanceZones: prev.clearanceZones.filter((z) => z.id !== state.selectedId),
                assemblySteps: prev.assemblySteps.filter((s) => s.id !== state.selectedId),
              }));
              state.selectedId = null;
              renderRightInspector();
              updateCadOverlayLive();
            },
          })
        )
      );

      if (selDim) {
        box.appendChild(el('input', {
          class: 'input', style: 'margin-bottom:8px', value: selDim.label,
          oninput: (e) => { selDim.label = e.target.value; saveAll(); renderDimList(listBox); },
        }));
        const g = el('div', { class: 'form-grid-2', style: 'margin-bottom:8px' });
        g.appendChild(el('label', { class: 'field' },
          el('span', { class: 'field-label', text: '画像算出値' }),
          el('div', { class: 'field-static mono', text: Number(selDim.measuredMm).toFixed(3) + (selDim.kind === 'angle' ? ' °' : ' mm') })
        ));
        g.appendChild(el('label', { class: 'field' },
          el('span', { class: 'field-label', text: '実測補正値 (mm)' }),
          el('input', {
            type: 'number', step: '0.001', class: 'input mono', placeholder: '実測入力',
            value: selDim.manualOverrideMm != null ? selDim.manualOverrideMm : '',
            oninput: (e) => {
              selDim.manualOverrideMm = e.target.value === '' ? undefined : Number(e.target.value);
              saveAll();
              updateCadOverlayLive();
              renderDimList(listBox);
            },
          })
        ));
        box.appendChild(g);
        box.appendChild(el('label', { class: 'field', style: 'margin-bottom:8px' },
          el('span', { class: 'field-label', text: '目標公差 (±mm)' }),
          el('input', {
            type: 'number', step: '0.001', class: 'input mono', value: selDim.toleranceMm,
            oninput: (e) => { selDim.toleranceMm = Math.max(0.0001, Number(e.target.value) || 0.001); saveAll(); },
          })
        ));
        box.appendChild(el('textarea', {
          rows: 2, class: 'textarea', placeholder: '計測メモ・実測器種など', value: selDim.notes,
          oninput: (e) => { selDim.notes = e.target.value; saveAll(); },
        }));
      }

      if (selZone) {
        box.appendChild(el('input', {
          class: 'input', style: 'margin-bottom:8px', value: selZone.label,
          oninput: (e) => { selZone.label = e.target.value; saveAll(); updateCadOverlayLive(); },
        }));
        const g = el('div', { class: 'form-grid-2', style: 'margin-bottom:8px' });
        g.appendChild(el('label', { class: 'field' },
          el('span', { class: 'field-label', text: '必要余白 (mm)' }),
          el('input', {
            type: 'number', step: '0.5', class: 'input mono', value: selZone.minClearanceMm,
            oninput: (e) => { selZone.minClearanceMm = Number(e.target.value) || 0; saveAll(); updateCadOverlayLive(); },
          })
        ));
        const rSel = el('select', {
          class: 'select',
          onchange: (e) => { selZone.riskLevel = e.target.value; saveAll(); updateCadOverlayLive(); },
        },
          el('option', { value: 'ok', text: '安全 (確保済)' }),
          el('option', { value: 'caution', text: '注意 (要確認)' }),
          el('option', { value: 'critical', text: '干渉警戒' })
        );
        rSel.value = selZone.riskLevel;
        g.appendChild(el('label', { class: 'field' }, el('span', { class: 'field-label', text: '干渉リスク' }), rSel));
        box.appendChild(g);
        box.appendChild(el('textarea', {
          rows: 2, class: 'textarea', value: selZone.notes,
          oninput: (e) => { selZone.notes = e.target.value; saveAll(); },
        }));
      }

      if (selStep) {
        box.appendChild(el('input', {
          class: 'input', style: 'margin-bottom:8px', value: selStep.title,
          oninput: (e) => { selStep.title = e.target.value; saveAll(); },
        }));
        box.appendChild(el('textarea', {
          rows: 2, class: 'textarea', value: selStep.detail,
          oninput: (e) => { selStep.detail = e.target.value; saveAll(); },
        }));
      }
      panel.appendChild(box);
    }

    const listSec = el('div', { class: 'panel-section' });
    listSec.appendChild(
      el('div', { class: 'panel-title-row' },
        el('h2', { class: 'panel-title', text: '計測寸法一覧 (' + p.dimensions.length + ')' }),
        el('span', { class: 'mono', style: 'font-size:10px;color:#64748b', text: '±0.001mm' })
      )
    );
    const listBox = el('div', { class: 'dim-list' });
    renderDimList(listBox);
    listSec.appendChild(listBox);
    panel.appendChild(listSec);

    const sumSec = el('div', { class: 'panel-section', style: 'border-bottom:0;display:flex;flex-direction:column;gap:12px;font-size:12px' });
    sumSec.appendChild(
      el('div', null,
        el('div', { class: 'panel-title-row', style: 'margin-bottom:4px' },
          el('strong', { text: 'チャック機能概要' }),
          el('button', { class: 'btn-link', text: '手順・動線 →', onclick: () => { state.activeTab = 'procedure'; render(); } })
        ),
        el('p', { class: 'muted-note', text: (p.chuck.type || '未設定') + ' · ' + p.chuck.jawCount + '爪 · ' + (p.chuck.clampingRangeMm || '-') })
      )
    );
    const crit = p.clearanceZones.filter((z) => z.riskLevel === 'critical').length;
    const caut = p.clearanceZones.filter((z) => z.riskLevel === 'caution').length;
    sumSec.appendChild(
      el('div', { class: 'divider-top' },
        el('div', { class: 'panel-title-row', style: 'margin-bottom:4px' },
          el('strong', { text: '評価機能・動線注意' }),
          el('button', { class: 'btn-link', text: '評価機能 →', onclick: () => { state.activeTab = 'evaluation'; render(); } })
        ),
        el('p', { class: 'muted-note', text: '干渉警戒 ' + crit + '件 / 注意 ' + caut + '件' })
      )
    );
    panel.appendChild(sumSec);
  }

  function renderDimList(container) {
    container.innerHTML = '';
    const p = activeProject();
    if (p.dimensions.length === 0) {
      container.appendChild(el('p', { class: 'muted-note', style: 'padding:12px 0;text-align:center', text: '左の「直線寸法」や「径・円計測」で画像上をクリックしてください。' }));
      return;
    }
    p.dimensions.forEach((d) => {
      const val = d.manualOverrideMm != null ? d.manualOverrideMm : d.measuredMm;
      const srcLabel = d.source === 'ai' ? 'AI解析' : d.source === 'local-cv' ? 'CV自動' : d.source === 'subpixel' ? 'サブpx' : '手動';
      const btn = el('button', {
        type: 'button',
        class: 'dim-item' + (state.selectedId === d.id ? ' is-selected' : ''),
        onclick: () => {
          state.selectedId = d.id;
          renderRightInspector();
          updateCadOverlayLive();
        },
      },
        el('div', { class: 'dim-item-top' },
          el('span', { class: 'dim-item-name', text: d.label }),
          el('span', { class: 'dim-item-val', text: (d.kind === 'circle' ? 'Ø' : '') + Number(val).toFixed(3) + (d.kind === 'angle' ? '°' : 'mm') })
        ),
        el('div', { class: 'dim-item-meta', text: srcLabel + (d.manualOverrideMm != null ? ' · 実測補正済' : '') })
      );
      container.appendChild(btn);
    });
  }

  function renderCadView(container) {
    const p = activeProject();
    const budget = computeUncertaintyBudget(p.calibration);
    const layout = el('div', { class: 'cad-layout' });

    // Left Sidebar
    const left = el('aside', { class: 'sidebar-left' });

    const toolSec = el('div', { class: 'panel-section' });
    toolSec.appendChild(el('h2', { class: 'panel-title', text: '作図・計測ツール' }));
    const toolList = el('div', { class: 'tool-list' });
    TOOL_ITEMS.forEach((item) => {
      toolList.appendChild(
        el('button', {
          type: 'button',
          class: 'tool-btn' + (state.activeTool === item.id ? ' is-active' : ''),
          text: item.label,
          onclick: () => {
            state.activeTool = item.id;
            state.draftPoints = [];
            renderCadView(container);
          },
        })
      );
    });
    toolSec.appendChild(toolList);
    const activeInfo = TOOL_ITEMS.find((t) => t.id === state.activeTool);
    toolSec.appendChild(el('p', { class: 'tool-hint', text: activeInfo ? activeInfo.hint : '' }));
    left.appendChild(toolSec);

    // Video Frame Scrubber
    if (state.videoUrl) {
      const vSec = el('div', { class: 'panel-section is-muted' });
      const video = el('video', { src: state.videoUrl, class: 'video-preview', muted: true, playsinline: true });
      const slider = el('input', { type: 'range', min: 0, max: 1, step: 0.033, value: 0, class: 'range-input', style: 'margin-top:6px' });
      const timeTxt = el('span', { class: 'mono', text: '0.00s / 0.00s' });
      const playBtn = el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '再生' });
      video.addEventListener('loadedmetadata', () => {
        slider.max = String(Math.max(0.1, video.duration || 0));
        timeTxt.textContent = '0.00s / ' + (video.duration || 0).toFixed(2) + 's';
      });
      video.addEventListener('timeupdate', () => {
        slider.value = String(video.currentTime);
        timeTxt.textContent = video.currentTime.toFixed(2) + 's / ' + (video.duration || 0).toFixed(2) + 's';
      });
      slider.addEventListener('input', () => {
        video.currentTime = Number(slider.value);
      });
      playBtn.addEventListener('click', () => {
        if (video.paused) { video.play().catch(() => {}); playBtn.textContent = '停止'; }
        else { video.pause(); playBtn.textContent = '再生'; }
      });
      vSec.appendChild(el('div', { class: 'panel-title-row' },
        el('strong', { style: 'font-size:12px', text: '動画フレーム抽出' }),
        el('button', { class: 'btn-link', text: '閉じる', onclick: () => { clearVideo(); renderCadView(container); } })
      ));
      vSec.appendChild(video);
      vSec.appendChild(slider);
      vSec.appendChild(el('div', { class: 'video-controls' }, timeTxt,
        el('div', { class: 'inline-actions', style: 'gap:4px' },
          el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '-1F', onclick: () => { video.currentTime = Math.max(0, video.currentTime - 0.033); } }),
          playBtn,
          el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '+1F', onclick: () => { video.currentTime = Math.min(video.duration || 0, video.currentTime + 0.033); } })
        )
      ));
      vSec.appendChild(el('button', {
        type: 'button', class: 'btn btn-dark', style: 'width:100%;margin-top:8px', text: '現在フレームを計測画像に設定',
        onclick: () => {
          if (!video.videoWidth) return;
          const sc = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
          const w = Math.max(1, Math.round(video.videoWidth * sc));
          const h = Math.max(1, Math.round(video.videoHeight * sc));
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(video, 0, 0, w, h);
          const dataUrl = c.toDataURL('image/jpeg', 0.86);
          updateProject((prev) => Object.assign({}, prev, {
            mediaType: 'video-frame', imageDataUrl: dataUrl, imageWidth: w, imageHeight: h,
            frameTimestampSec: Number(video.currentTime.toFixed(2)), updatedAt: new Date().toISOString(),
          }));
          loadActiveImage(() => render());
          notify('動画のフレームを計測画像として保存しました。', false);
        },
      }));
      left.appendChild(vSec);
    }

    // ±0.001mm Uncertainty Budget
    const budSec = el('div', { class: 'panel-section' });
    budSec.appendChild(el('div', { class: 'panel-title-row' },
      el('h2', { class: 'panel-title', text: '±0.001mm 精度・誤差診断' }),
      el('span', { class: budget.meetsOneMicron ? 'status-ok' : 'status-warn', text: budget.meetsOneMicron ? '● 圏内' : '▲ 要校正/接写' })
    ));
    budSec.appendChild(el('div', { class: 'budget-box' },
      el('div', { style: 'font-size:11px;color:#64748b', text: '実効推定誤差 (RSS合成)' }),
      el('div', { class: 'mono budget-value' + (budget.meetsOneMicron ? ' is-ok' : ''), text: '±' + budget.totalErrorMm.toFixed(4) + ' mm' }),
      el('div', { class: 'budget-rows mono' },
        el('div', { class: 'budget-row' }, el('span', { text: '分解能' }), el('span', { text: p.calibration.calibrated ? budget.mmPerPx.toFixed(4) + ' mm/px' : '未校正' })),
        el('div', { class: 'budget-row' }, el('span', { text: 'エッジ誤差' }), el('span', { text: '±' + budget.pixelErrorMm.toFixed(4) + ' mm' })),
        el('div', { class: 'budget-row' }, el('span', { text: '傾き・歪み' }), el('span', { text: '±' + budget.tiltErrorMm.toFixed(4) + ' mm' })),
        el('div', { class: 'budget-row' }, el('span', { text: '熱膨張' }), el('span', { text: '±' + budget.thermalErrorMm.toFixed(4) + ' mm' }))
      )
    ));
    budSec.appendChild(el('p', { class: 'tool-hint', text: budget.guidance }));
    const ctrl = el('div', { class: 'control-stack' });
    ctrl.appendChild(el('label', { class: 'check-row' },
      el('span', { text: 'サブピクセルエッジスナップ' }),
      el('input', { type: 'checkbox', checked: p.calibration.subPixelSnap, onchange: (e) => { updateProject((prev) => Object.assign({}, prev, { calibration: Object.assign({}, prev.calibration, { subPixelSnap: e.target.checked }) })); renderCadView(container); } })
    ));
    ctrl.appendChild(el('label', { class: 'range-label' },
      el('div', { class: 'range-head' }, el('span', { text: 'レンズ歪み・傾き残差' }), el('span', { class: 'mono', text: p.calibration.tiltErrorPct.toFixed(2) + '%' })),
      el('input', { type: 'range', min: 0.001, max: 1.5, step: 0.005, value: p.calibration.tiltErrorPct, class: 'range-input', oninput: (e) => { updateProject((prev) => Object.assign({}, prev, { calibration: Object.assign({}, prev.calibration, { tiltErrorPct: Number(e.target.value) }) })); }, onchange: () => renderCadView(container) })
    ));
    ctrl.appendChild(el('label', { class: 'range-label' },
      el('div', { class: 'range-head' }, el('span', { text: '熱ドリフト補正想定' }), el('span', { class: 'mono', text: p.calibration.thermalDriftMm.toFixed(4) + ' mm' })),
      el('input', { type: 'range', min: 0, max: 0.01, step: 0.0002, value: p.calibration.thermalDriftMm, class: 'range-input', oninput: (e) => { updateProject((prev) => Object.assign({}, prev, { calibration: Object.assign({}, prev.calibration, { thermalDriftMm: Number(e.target.value) }) })); }, onchange: () => renderCadView(container) })
    ));
    budSec.appendChild(ctrl);
    left.appendChild(budSec);

    // Layers
    const laySec = el('div', { class: 'panel-section' });
    laySec.appendChild(el('h2', { class: 'panel-title', text: 'CAD表示レイヤ' }));
    const layStack = el('div', { class: 'control-stack', style: 'margin-top:0' });
    [
      ['寸法・径オーバーレイ', 'showDims'],
      ['組付手順ピン', 'showPins'],
      ['動線・干渉チェック枠', 'showZones'],
      ['方眼グリッド', 'showGrid'],
      ['CADエッジ輪郭抽出', 'showEdges'],
    ].forEach(([lbl, key]) => {
      layStack.appendChild(el('label', { class: 'check-row' },
        el('span', { text: lbl }),
        el('input', {
          type: 'checkbox', checked: state[key],
          onchange: (e) => {
            state[key] = e.target.checked;
            if (key === 'showEdges' && state.showEdges && state.imgEl) {
              state.edgeCanvasData = buildEdgeOverlayCanvas(state.imgEl, state.edgeThreshold);
            }
            renderCadView(container);
          },
        })
      ));
    });
    if (state.showEdges) {
      layStack.appendChild(el('label', { class: 'check-row' },
        el('span', { text: '線画ブループリントモード' }),
        el('input', { type: 'checkbox', checked: state.wireframeOnly, onchange: (e) => { state.wireframeOnly = e.target.checked; renderCadView(container); } })
      ));
      layStack.appendChild(el('label', { class: 'range-label' },
        el('div', { class: 'range-head' }, el('span', { text: 'エッジ検出しきい値' }), el('span', { class: 'mono', text: String(state.edgeThreshold) })),
        el('input', {
          type: 'range', min: 20, max: 140, step: 2, value: state.edgeThreshold, class: 'range-input',
          onchange: (e) => {
            state.edgeThreshold = Number(e.target.value);
            if (state.imgEl) state.edgeCanvasData = buildEdgeOverlayCanvas(state.imgEl, state.edgeThreshold);
            renderCadView(container);
          },
        })
      ));
    }
    laySec.appendChild(layStack);
    left.appendChild(laySec);

    // Active Engine summary
    const engSec = el('div', { class: 'panel-section is-muted push-bottom' });
    engSec.appendChild(el('div', { style: 'font-size:11px;color:#64748b', text: '使用中の解析エンジン' }));
    engSec.appendChild(el('div', { style: 'font-size:12px;font-weight:600;margin-top:2px', text: engineLabel() }));
    engSec.appendChild(el('div', { class: 'row-inline', style: 'margin-top:8px' },
      el('button', { type: 'button', class: 'btn btn-primary btn-sm', style: 'flex:1', disabled: state.isAnalyzing, text: state.isAnalyzing ? '解析中...' : '解析を実行', onclick: runAnalysis }),
      el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '変更', onclick: () => { state.activeTab = 'settings'; render(); } })
    ));
    left.appendChild(engSec);

    // Center Viewport Stage
    const stageWrap = el('div', { class: 'cad-stage-wrap' });
    const hudCoords = el('span', { class: 'mono', style: 'color:#22d3ee;font-weight:500', text: 'X: ---  Y: --- mm' });
    const hudZoom = el('span', { class: 'mono', text: '拡大 ' + Math.round(state.zoom * 100) + '%' });
    const hudScale = el('span', { class: 'mono hide-md', text: '1px = ' + (p.calibration.calibrated ? p.calibration.mmPerPx.toFixed(4) + ' mm' : '未校正') });
    const hudSnap = el('span', { class: 'mono', style: 'color:#34d399' });

    const hud = el('div', { class: 'cad-hud' },
      el('div', { class: 'cad-hud-left' }, hudCoords, el('span', { style: 'color:#475569', text: '|' }), hudZoom, el('span', { class: 'hide-md', style: 'color:#475569', text: '|' }), hudScale, hudSnap),
      el('div', { class: 'cad-hud-right' },
        el('button', { type: 'button', class: 'cad-hud-btn', text: '−', title: '縮小', onclick: () => { state.zoom = Math.max(0.35, Number((state.zoom / 1.25).toFixed(3))); updateCadOverlayLive(); } }),
        el('button', { type: 'button', class: 'cad-hud-btn', text: '＋', title: '拡大', onclick: () => { state.zoom = Math.min(12, Number((state.zoom * 1.25).toFixed(3))); updateCadOverlayLive(); } }),
        el('button', { type: 'button', class: 'cad-hud-btn', text: '全体表示', onclick: () => { state.zoom = 1; state.pan = { x: 0, y: 0 }; updateCadOverlayLive(); } }),
        el('button', { type: 'button', class: 'cad-hud-btn' + (state.rightOpen ? ' is-active' : ''), text: state.rightOpen ? '右パネル隠す' : '寸法表表示', onclick: () => { state.rightOpen = !state.rightOpen; renderCadView(container); } })
      )
    );
    stageWrap.appendChild(hud);

    const viewport = el('div', {
      class: 'cad-viewport' + (state.showGrid ? ' has-grid' : '') + (state.activeTool === 'select' ? ' is-grab' : ' is-crosshair'),
    });
    const transform = el('div', { class: 'cad-transform' });

    if (!p.imageDataUrl) {
      transform.appendChild(el('div', { class: 'cad-empty-box' },
        el('div', { style: 'font-size:14px;font-weight:600', text: '画像が登録されていません' }),
        el('div', { style: 'font-size:12px;color:#94a3b8', text: 'スマホで撮影した試験機の写真や動画を読み込んでください。' }),
        el('button', {
          type: 'button', class: 'btn btn-primary', text: '写真・動画を開く',
          onmousedown: (e) => e.stopPropagation(),
          onclick: () => document.getElementById('mediaFileInput').click(),
        })
      ));
    } else if (state.imgError) {
      transform.appendChild(el('div', { class: 'cad-empty-box' },
        el('div', { style: 'font-size:14px;color:#fbbf24', text: '画像を読み込めませんでした。写真・動画を再アップロードしてください。' })
      ));
    } else {
      transform.appendChild(el('img', {
        src: p.imageDataUrl, alt: p.name, draggable: 'false', class: 'cad-photo',
        style: 'opacity:' + (state.wireframeOnly && state.showEdges ? 0.14 : 1),
      }));
    }

    const edgeCanvas = el('canvas', { class: 'cad-edge-canvas' + (state.showEdges ? '' : ' is-hidden') });
    if (state.showEdges && state.edgeCanvasData) {
      edgeCanvas.width = state.edgeCanvasData.width;
      edgeCanvas.height = state.edgeCanvasData.height;
      edgeCanvas.getContext('2d').drawImage(state.edgeCanvasData, 0, 0);
    }
    transform.appendChild(edgeCanvas);

    const svg = svgEl('svg', { class: 'cad-svg-overlay' });
    transform.appendChild(svg);
    viewport.appendChild(transform);

    // Inline Calibration Bar
    if (state.pendingCal) {
      const calInput = el('input', { type: 'number', step: '0.001', class: 'cad-cal-input', value: state.calInputMm });
      calInput.addEventListener('input', (e) => { state.calInputMm = e.target.value; });
      const calBar = el('div', { class: 'cad-cal-bar', onmousedown: (e) => e.stopPropagation() },
        el('span', { text: '基準ゲージの実寸法:' }),
        calInput,
        el('span', { class: 'mono', style: 'color:#cbd5e1', text: 'mm' }),
        el('button', {
          type: 'button', class: 'btn btn-sm', style: 'background:#059669;color:#fff;font-weight:600', text: '校正を適用',
          onclick: () => applyCalibration(Number(calInput.value)),
        }),
        el('button', { type: 'button', class: 'btn btn-sm', style: 'background:transparent;color:#cbd5e1', text: '取消', onclick: () => { state.pendingCal = null; renderCadView(container); } })
      );
      viewport.appendChild(calBar);
    } else {
      const isMobileHint = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
      viewport.appendChild(el('div', {
        class: 'cad-hint-bar',
        text: isMobileHint
          ? '1本指タップで計測 · 2本指ピンチで拡大縮小 · ダブルタップで全体表示'
          : 'ホイールで拡大縮小 · 選択モードまたはAlt+ドラッグでパン · ダブルクリックで全体表示',
      }));
    }

    // 8x Loupe
    const loupeCanvas = el('canvas', { width: 116, height: 116 });
    const loupeMode = el('span', { text: 'MANUAL' });
    const loupeWrap = el('div', { class: 'cad-loupe is-hidden' },
      loupeCanvas,
      el('div', { class: 'cad-loupe-label' }, el('span', { text: '8×ルーペ' }), loupeMode)
    );
    viewport.appendChild(loupeWrap);

    stageWrap.appendChild(viewport);

    // Right Inspector
    const rightPanel = el('aside', { class: 'sidebar-right' });

    // Mobile collapsible drawer tabs (hidden on desktop)
    layout.setAttribute('data-mobile-drawer', state.mobileDrawer);
    const mobileTabs = el('div', { class: 'mobile-drawer-tabs' },
      el('button', {
        type: 'button',
        class: 'mobile-drawer-btn' + (state.mobileDrawer === 'dims' ? ' is-active' : ''),
        text: '寸法一覧 (' + p.dimensions.length + ')',
        onclick: () => {
          state.mobileDrawer = 'dims';
          layout.setAttribute('data-mobile-drawer', 'dims');
          mobileTabs.querySelectorAll('button').forEach((b, i) => b.classList.toggle('is-active', i === 0));
        },
      }),
      el('button', {
        type: 'button',
        class: 'mobile-drawer-btn' + (state.mobileDrawer === 'settings' ? ' is-active' : ''),
        text: '精度・レイヤ・動画',
        onclick: () => {
          state.mobileDrawer = 'settings';
          layout.setAttribute('data-mobile-drawer', 'settings');
          mobileTabs.querySelectorAll('button').forEach((b, i) => b.classList.toggle('is-active', i === 1));
        },
      })
    );

    layout.appendChild(left);
    layout.appendChild(stageWrap);
    layout.appendChild(mobileTabs);
    layout.appendChild(rightPanel);
    container.innerHTML = '';
    container.appendChild(layout);

    cadRefs = { viewport, transform, svg, hudCoords, hudZoom, hudSnap, loupeWrap, loupeCanvas, loupeMode, rightPanel };
    renderRightInspector();
    updateCadOverlayLive();

    // Pointer Events
    viewport.addEventListener('wheel', (e) => {
      e.preventDefault();
      state.zoom = Math.max(0.35, Math.min(12, Number((state.zoom * (e.deltaY < 0 ? 1.15 : 0.87)).toFixed(3))));
      updateCadOverlayLive();
    }, { passive: false });

    viewport.addEventListener('dblclick', () => {
      state.zoom = 1;
      state.pan = { x: 0, y: 0 };
      updateCadOverlayLive();
    });

    viewport.addEventListener('mousedown', (e) => {
      if (e.button === 1 || (e.button === 0 && e.altKey)) {
        e.preventDefault();
        dragState = { kind: 'pan', startX: e.clientX, startY: e.clientY, origX: state.pan.x, origY: state.pan.y };
        viewport.classList.add('is-grabbing');
        return;
      }
      if (e.button !== 0) return;
      const rawPt = clientToNorm(e.clientX, e.clientY);
      if (!rawPt) return;

      if (state.activeTool === 'select' || !activeProject().imageDataUrl) {
        dragState = { kind: 'pan', startX: e.clientX, startY: e.clientY, origX: state.pan.x, origY: state.pan.y };
        viewport.classList.add('is-grabbing');
        return;
      }

      let pt = rawPt;
      let snapped = false;
      if (activeProject().calibration.subPixelSnap && state.sampleCanvas && state.activeTool !== 'clearance' && state.activeTool !== 'stepPin') {
        const res = snapToNearestEdgeSubPixel(state.sampleCanvas, rawPt, 12);
        pt = res.point;
        snapped = res.snapped;
      }

      if (state.activeTool === 'stepPin') {
        const nextNo = activeProject().assemblySteps.length + 1;
        const id = 'step-' + Date.now();
        updateProject((prev) => Object.assign({}, prev, {
          updatedAt: new Date().toISOString(),
          assemblySteps: prev.assemblySteps.concat([{
            id, stepNo: nextNo, title: '新規組付工程 ' + nextNo, detail: '対象部の清掃・確認・締付を実施します。',
            tool: '標準工具', torqueNm: '', safetyNote: '挟まれ注意・保護具着用', completed: false, pin: pt,
          }]),
        }));
        state.selectedId = id;
        state.activeTool = 'select';
        renderCadView(container);
        return;
      }

      if (state.activeTool === 'calibrate') {
        if (state.draftPoints.length === 0) {
          state.draftPoints = [pt];
          updateCadOverlayLive();
        } else {
          state.pendingCal = { p1: state.draftPoints[0], p2: pt };
          state.calInputMm = String(activeProject().calibration.referenceLengthMm || 25);
          state.draftPoints = [];
          renderCadView(container);
        }
        return;
      }

      if (state.activeTool === 'linear' || state.activeTool === 'circle') {
        if (state.draftPoints.length === 0) {
          state.draftPoints = [pt];
          updateCadOverlayLive();
        } else {
          const p1 = state.draftPoints[0];
          const pr = activeProject();
          const px = normDistPx(p1, pt, pr.imageWidth, pr.imageHeight);
          if (px >= 2) {
            const mmPerPx = pr.calibration.calibrated ? pr.calibration.mmPerPx : 0.25;
            const val = state.activeTool === 'circle' ? px * 2 * mmPerPx : px * mmPerPx;
            const id = 'dim-' + Date.now();
            const count = pr.dimensions.filter((d) => d.kind === state.activeTool).length + 1;
            updateProject((prev) => Object.assign({}, prev, {
              updatedAt: new Date().toISOString(),
              dimensions: prev.dimensions.concat([{
                id, label: state.activeTool === 'circle' ? '径計測 Ø (' + count + ')' : '直線寸法 (' + count + ')',
                kind: state.activeTool, category: state.activeTool === 'circle' ? 'specimen' : 'fixture',
                p1, p2: pt, measuredMm: Number(val.toFixed(3)), toleranceMm: 0.001,
                source: snapped ? 'subpixel' : 'manual',
                notes: pr.calibration.calibrated ? (snapped ? 'サブピクセルエッジスナップ計測' : '手動クリック計測') : '未校正仮スケール(0.25mm/px)',
              }]),
            }));
            state.selectedId = id;
          }
          state.draftPoints = [];
          renderRightInspector();
          updateCadOverlayLive();
        }
        return;
      }

      if (state.activeTool === 'angle') {
        state.draftPoints = state.draftPoints.concat([pt]);
        if (state.draftPoints.length === 3) {
          const pr = activeProject();
          const deg = computeAngleDeg(state.draftPoints[0], state.draftPoints[1], state.draftPoints[2], pr.imageWidth, pr.imageHeight);
          const id = 'ang-' + Date.now();
          updateProject((prev) => Object.assign({}, prev, {
            updatedAt: new Date().toISOString(),
            dimensions: prev.dimensions.concat([{
              id, label: '角度計測 #' + (prev.dimensions.filter((d) => d.kind === 'angle').length + 1),
              kind: 'angle', category: 'fixture', p1: state.draftPoints[0], p2: state.draftPoints[1], p3: state.draftPoints[2],
              measuredMm: Number(deg.toFixed(2)), toleranceMm: 0.1, source: snapped ? 'subpixel' : 'manual', notes: '3点指定角度計測',
            }]),
          }));
          state.selectedId = id;
          state.draftPoints = [];
          renderRightInspector();
        }
        updateCadOverlayLive();
        return;
      }

      if (state.activeTool === 'clearance') {
        if (state.draftPoints.length === 0) {
          state.draftPoints = [pt];
          updateCadOverlayLive();
        } else {
          const a = state.draftPoints[0];
          const pr = activeProject();
          const x = Math.min(a.x, pt.x), y = Math.min(a.y, pt.y);
          const w = Math.max(0.04, Math.abs(pt.x - a.x)), h = Math.max(0.04, Math.abs(pt.y - a.y));
          const mmPerPx = pr.calibration.calibrated ? pr.calibration.mmPerPx : 0.25;
          const id = 'zone-' + Date.now();
          updateProject((prev) => Object.assign({}, prev, {
            updatedAt: new Date().toISOString(),
            clearanceZones: prev.clearanceZones.concat([{
              id, label: '動線・確保域 #' + (prev.clearanceZones.length + 1), zoneType: 'operator',
              x, y, width: w, height: h,
              minClearanceMm: Number((Math.min(w * prev.imageWidth, h * prev.imageHeight) * mmPerPx).toFixed(1)),
              riskLevel: 'caution', notes: '図上でドラッグ移動・右側で編集できます。',
            }]),
          }));
          state.selectedId = id;
          state.draftPoints = [];
          state.activeTool = 'select';
          renderCadView(container);
        }
      }
    });

    viewport.addEventListener('mousemove', (e) => {
      if (dragState) {
        if (dragState.kind === 'pan') {
          state.pan = { x: dragState.origX + (e.clientX - dragState.startX), y: dragState.origY + (e.clientY - dragState.startY) };
          updateCadOverlayLive();
          return;
        }
        const { baseW, baseH } = getStageGeometry();
        const dx = (e.clientX - dragState.startX) / (baseW * state.zoom);
        const dy = (e.clientY - dragState.startY) / (baseH * state.zoom);
        if (dragState.kind === 'zone') {
          const z = activeProject().clearanceZones.find((item) => item.id === dragState.id);
          if (z) {
            z.x = Math.max(0, Math.min(1 - z.width, dragState.origX + dx));
            z.y = Math.max(0, Math.min(1 - z.height, dragState.origY + dy));
          }
        } else if (dragState.kind === 'pin') {
          const s = activeProject().assemblySteps.find((item) => item.id === dragState.id);
          if (s && s.pin) {
            s.pin.x = Math.max(0.02, Math.min(0.98, dragState.origX + dx));
            s.pin.y = Math.max(0.02, Math.min(0.98, dragState.origY + dy));
          }
        }
        updateCadOverlayLive();
        return;
      }

      const rawPt = clientToNorm(e.clientX, e.clientY);
      state.hoverRawNorm = rawPt;
      if (!rawPt) {
        state.hoverNorm = null;
        state.isSnapped = false;
      } else if (activeProject().calibration.subPixelSnap && state.sampleCanvas && state.activeTool !== 'select' && state.activeTool !== 'clearance') {
        const res = snapToNearestEdgeSubPixel(state.sampleCanvas, rawPt, 12);
        state.hoverNorm = res.point;
        state.snapStrength = res.strength;
        state.isSnapped = res.snapped;
      } else {
        state.hoverNorm = rawPt;
        state.snapStrength = 0;
        state.isSnapped = false;
      }
      updateCadOverlayLive();
    });

    const endDrag = () => {
      if (dragState && (dragState.kind === 'zone' || dragState.kind === 'pin')) saveAll();
      dragState = null;
      viewport.classList.remove('is-grabbing');
    };
    viewport.addEventListener('mouseup', endDrag);
    viewport.addEventListener('mouseleave', () => {
      endDrag();
      state.hoverNorm = null;
      updateCadOverlayLive();
    });

    // Touch gestures for smartphone (1-finger tap/pan, 2-finger pinch-zoom & pan)
    let touchState = null;
    let lastTapTime = 0;

    viewport.addEventListener('touchstart', (e) => {
      if (e.target && e.target.closest && e.target.closest('button, input, select, textarea, .cad-cal-bar')) {
        return;
      }
      if (e.touches.length === 2) {
        e.preventDefault();
        const t1 = e.touches[0], t2 = e.touches[1];
        const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        const midX = (t1.clientX + t2.clientX) / 2;
        const midY = (t1.clientY + t2.clientY) / 2;
        touchState = { kind: 'pinch', startDist: Math.max(10, dist), startZoom: state.zoom, startMidX: midX, startMidY: midY, startPanX: state.pan.x, startPanY: state.pan.y };
        return;
      }
      if (e.touches.length === 1) {
        const t = e.touches[0];
        const now = Date.now();
        if (state.activeTool === 'select' && now - lastTapTime < 280) {
          state.zoom = 1;
          state.pan = { x: 0, y: 0 };
          updateCadOverlayLive();
          lastTapTime = 0;
          return;
        }
        lastTapTime = now;

        if (state.activeTool === 'select' || !activeProject().imageDataUrl) {
          e.preventDefault();
          touchState = { kind: 'pan', startX: t.clientX, startY: t.clientY, startPanX: state.pan.x, startPanY: state.pan.y };
        } else {
          e.preventDefault();
          const rawPt = clientToNorm(t.clientX, t.clientY);
          if (rawPt) {
            state.hoverRawNorm = rawPt;
            if (activeProject().calibration.subPixelSnap && state.sampleCanvas && state.activeTool !== 'clearance' && state.activeTool !== 'stepPin') {
              const res = snapToNearestEdgeSubPixel(state.sampleCanvas, rawPt, 14);
              state.hoverNorm = res.point;
              state.snapStrength = res.strength;
              state.isSnapped = res.snapped;
            } else {
              state.hoverNorm = rawPt;
              state.isSnapped = false;
            }
            updateCadOverlayLive();
            touchState = { kind: 'measure', clientX: t.clientX, clientY: t.clientY };
          }
        }
      }
    }, { passive: false });

    viewport.addEventListener('touchmove', (e) => {
      if (!touchState) return;
      if (touchState.kind === 'pinch' && e.touches.length < 2) {
        touchState = null;
        return;
      }
      if (e.touches.length === 2 && touchState.kind === 'pinch') {
        e.preventDefault();
        const t1 = e.touches[0], t2 = e.touches[1];
        const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        const midX = (t1.clientX + t2.clientX) / 2;
        const midY = (t1.clientY + t2.clientY) / 2;
        state.zoom = Math.max(0.35, Math.min(12, Number((touchState.startZoom * (dist / touchState.startDist)).toFixed(3))));
        state.pan = { x: touchState.startPanX + (midX - touchState.startMidX), y: touchState.startPanY + (midY - touchState.startMidY) };
        updateCadOverlayLive();
        return;
      }
      if (e.touches.length === 1 && touchState.kind === 'pan') {
        e.preventDefault();
        const t = e.touches[0];
        state.pan = { x: touchState.startPanX + (t.clientX - touchState.startX), y: touchState.startPanY + (t.clientY - touchState.startY) };
        updateCadOverlayLive();
        return;
      }
      if (e.touches.length === 1 && touchState.kind === 'measure') {
        e.preventDefault();
        const t = e.touches[0];
        touchState.clientX = t.clientX;
        touchState.clientY = t.clientY;
        const rawPt = clientToNorm(t.clientX, t.clientY);
        if (rawPt) {
          state.hoverRawNorm = rawPt;
          if (activeProject().calibration.subPixelSnap && state.sampleCanvas && state.activeTool !== 'clearance' && state.activeTool !== 'stepPin') {
            const res = snapToNearestEdgeSubPixel(state.sampleCanvas, rawPt, 14);
            state.hoverNorm = res.point;
            state.snapStrength = res.strength;
            state.isSnapped = res.snapped;
          } else {
            state.hoverNorm = rawPt;
            state.isSnapped = false;
          }
          updateCadOverlayLive();
        }
      }
    }, { passive: false });

    viewport.addEventListener('touchend', () => {
      if (touchState && touchState.kind === 'measure') {
        const fakeEvt = new MouseEvent('mousedown', {
          bubbles: false,
          cancelable: true,
          button: 0,
          clientX: touchState.clientX,
          clientY: touchState.clientY,
        });
        viewport.dispatchEvent(fakeEvt);
      }
      touchState = null;
    });

    viewport.addEventListener('touchcancel', () => {
      touchState = null;
    });
  }

  function applyCalibration(refMm) {
    if (!state.pendingCal || !isFinite(refMm) || refMm <= 0) return;
    const p = activeProject();
    const px = normDistPx(state.pendingCal.p1, state.pendingCal.p2, p.imageWidth, p.imageHeight);
    if (px < 1) return;
    const newScale = refMm / px;
    const cal = state.pendingCal;

    updateProject((prev) => {
      const others = prev.dimensions.filter((d) => d.kind !== 'reference').map((d) => {
        if (d.kind === 'angle' && d.p3) {
          return Object.assign({}, d, { measuredMm: Number(computeAngleDeg(d.p1, d.p2, d.p3, prev.imageWidth, prev.imageHeight).toFixed(2)) });
        }
        const dpx = normDistPx(d.p1, d.p2, prev.imageWidth, prev.imageHeight);
        return Object.assign({}, d, { measuredMm: Number((d.kind === 'circle' ? dpx * 2 * newScale : dpx * newScale).toFixed(3)) });
      });
      const refDim = {
        id: 'dim-cal-ref-' + Date.now(),
        label: '基準ゲージ (' + refMm.toFixed(3) + ' mm)',
        kind: 'reference',
        category: 'reference',
        p1: cal.p1,
        p2: cal.p2,
        measuredMm: refMm,
        manualOverrideMm: refMm,
        toleranceMm: 0.001,
        source: prev.calibration.subPixelSnap ? 'subpixel' : 'manual',
        notes: '2点校正により基準スケールを更新。',
      };
      return Object.assign({}, prev, {
        updatedAt: new Date().toISOString(),
        calibration: Object.assign({}, prev.calibration, {
          calibrated: true, p1: cal.p1, p2: cal.p2, referenceLengthMm: refMm, mmPerPx: newScale,
        }),
        dimensions: [refDim].concat(others),
      });
    });

    state.pendingCal = null;
    state.activeTool = 'linear';
    notify('基準校正を適用しました (1px = ' + newScale.toFixed(4) + ' mm)。', false);
    render();
  }

  /* ---------------------------------------------------------------
   * Procedure & Clearance View
   * --------------------------------------------------------------- */
  function renderProcedureView(container) {
    const p = activeProject();
    const wrap = el('div', { class: 'page-scroll' });
    const inner = el('div', { class: 'page-container' });

    inner.appendChild(el('div', { class: 'page-header' },
      el('h1', { text: 'チャック機能・組付手順・動線確保' }),
      el('p', { text: 'チャック機構の特徴、作業者向けの組付け手順、工具スイングや作業動線の確保・干渉リスクを管理します。' })
    ));

    // Chuck Card
    const chuckCard = el('section', { class: 'card' });
    chuckCard.appendChild(el('h2', { class: 'card-title', style: 'margin-bottom:14px', text: '01. チャック機能・クランプ機構' }));
    const cGrid = el('div', { class: 'form-grid-4' });
    const chuckField = (label, key, cls, type) =>
      el('label', { class: 'field ' + (cls || '') },
        el('span', { class: 'field-label', text: label }),
        el(type === 'textarea' ? 'textarea' : 'input', {
          class: type === 'textarea' ? 'textarea' : 'input' + (key === 'jawCount' || key.includes('Mm') || key.includes('Kn') ? ' mono' : ''),
          type: type === 'number' ? 'number' : undefined,
          rows: type === 'textarea' ? 2 : undefined,
          value: p.chuck[key],
          oninput: (e) => { p.chuck[key] = type === 'number' ? Math.max(1, Number(e.target.value) || 3) : e.target.value; saveAll(); },
        })
      );
    cGrid.appendChild(chuckField('チャック形式', 'type', 'span-2'));
    cGrid.appendChild(chuckField('駆動方式', 'actuation', 'span-2'));
    cGrid.appendChild(chuckField('爪数', 'jawCount', '', 'number'));
    cGrid.appendChild(chuckField('把持範囲', 'clampingRangeMm'));
    cGrid.appendChild(chuckField('爪ストローク', 'strokeMm'));
    cGrid.appendChild(chuckField('最大把持力', 'grippingForceKn'));
    cGrid.appendChild(chuckField('芯出し・繰返し精度', 'repeatabilityMm', 'span-2'));
    cGrid.appendChild(chuckField('機構補足・注意点', 'notes', 'span-2', 'textarea'));
    chuckCard.appendChild(cGrid);
    inner.appendChild(chuckCard);

    // Assembly Steps Card
    const doneCount = p.assemblySteps.filter((s) => s.completed).length;
    const total = p.assemblySteps.length;
    const pct = total ? Math.round((doneCount / total) * 100) : 0;
    const stepCard = el('section', { class: 'card' });
    stepCard.appendChild(el('div', { class: 'card-head' },
      el('div', null,
        el('h2', { class: 'card-title', text: '02. 組付け・段取り手順' }),
        el('p', { class: 'card-sub mono', text: '完了進捗: ' + doneCount + ' / ' + total + ' 工程 (' + pct + '%)' })
      ),
      el('button', {
        type: 'button', class: 'btn btn-primary btn-sm', text: '＋ 手順を追加',
        onclick: () => {
          const n = p.assemblySteps.length + 1;
          p.assemblySteps.push({ id: 'step-' + Date.now(), stepNo: n, title: '新規組付工程 ' + n, detail: '作業内容を入力してください。', tool: '標準工具', torqueNm: '', safetyNote: '挟まれ注意', completed: false, pin: { x: 0.5, y: 0.5 } });
          saveAll();
          renderProcedureView(container);
        },
      })
    ));
    stepCard.appendChild(el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: 'width:' + pct + '%' })));

    p.assemblySteps.forEach((step) => {
      const row = el('div', { class: 'step-row' });
      const titleInput = el('input', {
        class: 'input' + (step.completed ? ' text-strike' : ''), style: 'font-weight:600;flex:1', value: step.title,
        oninput: (e) => { step.title = e.target.value; saveAll(); },
      });
      row.appendChild(el('div', { class: 'step-head' },
        el('input', { type: 'checkbox', checked: step.completed, onchange: (e) => { step.completed = e.target.checked; saveAll(); renderProcedureView(container); } }),
        el('span', { class: 'step-num', text: String(step.stepNo).padStart(2, '0') }),
        titleInput,
        step.pin ? el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '図上で確認', onclick: () => { state.selectedId = step.id; state.activeTab = 'cad'; render(); } }) : null,
        el('button', {
          type: 'button', class: 'btn btn-ghost btn-sm', style: 'color:#dc2626', text: '削除',
          onclick: () => {
            p.assemblySteps = p.assemblySteps.filter((s) => s.id !== step.id).map((s, i) => Object.assign({}, s, { stepNo: i + 1 }));
            saveAll();
            renderProcedureView(container);
          },
        })
      ));
      row.appendChild(el('div', { class: 'step-body' },
        el('textarea', { rows: 2, class: 'textarea', value: step.detail, oninput: (e) => { step.detail = e.target.value; saveAll(); } }),
        el('div', { class: 'step-meta-grid' },
          el('input', { class: 'input', placeholder: '使用工具', value: step.tool, oninput: (e) => { step.tool = e.target.value; saveAll(); } }),
          el('input', { class: 'input mono', placeholder: '締付トルク / 油圧目安', value: step.torqueNm, oninput: (e) => { step.torqueNm = e.target.value; saveAll(); } }),
          el('input', { class: 'input', style: 'background:#fffbeb;border-color:#fde68a', placeholder: '安全注意', value: step.safetyNote, oninput: (e) => { step.safetyNote = e.target.value; saveAll(); } })
        )
      ));
      stepCard.appendChild(row);
    });
    inner.appendChild(stepCard);

    // Clearance Zones Card
    const zCard = el('section', { class: 'card' });
    zCard.appendChild(el('div', { class: 'card-head' },
      el('div', null,
        el('h2', { class: 'card-title', text: '03. 組付け時の動線確保・干渉チェック' }),
        el('p', { class: 'card-sub', text: 'CAD画面上でドラッグして位置を調整できます。' })
      ),
      el('button', {
        type: 'button', class: 'btn btn-outline btn-sm', text: '＋ 動線枠を追加',
        onclick: () => {
          p.clearanceZones.push({ id: 'zone-' + Date.now(), label: '新規動線・確保枠 #' + (p.clearanceZones.length + 1), zoneType: 'operator', x: 0.25, y: 0.65, width: 0.3, height: 0.2, minClearanceMm: 100, riskLevel: 'caution', notes: '' });
          saveAll();
          renderProcedureView(container);
        },
      })
    ));
    const table = el('table', { class: 'data-table' },
      el('thead', null, el('tr', null,
        el('th', { text: '名称' }), el('th', { text: '区分' }), el('th', { text: '必要余白 (mm)' }), el('th', { text: '判定' }), el('th', { text: '対策メモ' }), el('th', { text: '操作' })
      ))
    );
    const tbody = el('tbody');
    p.clearanceZones.forEach((z) => {
      const typeSel = el('select', { class: 'select', onchange: (e) => { z.zoneType = e.target.value; saveAll(); } });
      Object.keys(ZONE_TYPE_LABELS).forEach((k) => typeSel.appendChild(el('option', { value: k, text: ZONE_TYPE_LABELS[k] })));
      typeSel.value = z.zoneType;

      const riskSel = el('select', {
        class: 'select risk-' + z.riskLevel,
        onchange: (e) => { z.riskLevel = e.target.value; saveAll(); renderProcedureView(container); },
      },
        el('option', { value: 'ok', text: '● 安全確保' }),
        el('option', { value: 'caution', text: '▲ 要確認' }),
        el('option', { value: 'critical', text: '✖ 干渉警戒' })
      );
      riskSel.value = z.riskLevel;

      tbody.appendChild(el('tr', null,
        el('td', null, el('input', { class: 'input', style: 'min-width:160px', value: z.label, oninput: (e) => { z.label = e.target.value; saveAll(); } })),
        el('td', null, typeSel),
        el('td', null, el('input', { type: 'number', class: 'input mono', style: 'width:82px', value: z.minClearanceMm, oninput: (e) => { z.minClearanceMm = Number(e.target.value) || 0; saveAll(); } })),
        el('td', null, riskSel),
        el('td', null, el('input', { class: 'input', style: 'min-width:160px', value: z.notes, oninput: (e) => { z.notes = e.target.value; saveAll(); } })),
        el('td', { style: 'white-space:nowrap' },
          el('button', { type: 'button', class: 'btn btn-outline btn-sm', style: 'margin-right:4px', text: '図上表示', onclick: () => { state.selectedId = z.id; state.activeTab = 'cad'; render(); } }),
          el('button', { type: 'button', class: 'btn btn-ghost btn-sm', style: 'color:#dc2626', text: '削除', onclick: () => { p.clearanceZones = p.clearanceZones.filter((item) => item.id !== z.id); saveAll(); renderProcedureView(container); } })
        )
      ));
    });
    table.appendChild(tbody);
    zCard.appendChild(el('div', { class: 'table-wrap' }, table));
    inner.appendChild(zCard);

    wrap.appendChild(inner);
    container.innerHTML = '';
    container.appendChild(wrap);
  }

  /* ---------------------------------------------------------------
   * Evaluation Capabilities View
   * --------------------------------------------------------------- */
  function renderEvaluationView(container) {
    const p = activeProject();
    const wrap = el('div', { class: 'page-scroll' });
    const inner = el('div', { class: 'page-container', style: 'max-width:960px' });

    inner.appendChild(el('div', { class: 'page-header' },
      el('h1', { text: '試験機の動作・評価機能内容' }),
      el('p', { text: '遠隔地にある試験機が「何の動作で何を評価できるか」、軸構成・センサ・準拠規格を整理できます。' })
    ));

    inner.appendChild(el('div', { class: 'warn-banner' },
      el('strong', { text: '▲ ±0.001 mm（1 μm）計測のための重要確認事項' }),
      el('p', { style: 'margin:4px 0 0 0', text: p.evaluation.precisionWarning })
    ));

    inner.appendChild(el('section', { class: 'card', style: 'display:flex;flex-direction:column;gap:12px' },
      el('div', { class: 'form-grid-2' },
        el('label', { class: 'field' },
          el('span', { class: 'field-label', text: '試験機分類' }),
          el('input', { class: 'input', value: p.evaluation.machineCategory, oninput: (e) => { p.evaluation.machineCategory = e.target.value; saveAll(); } })
        ),
        el('label', { class: 'field' },
          el('span', { class: 'field-label', text: '対応試験片サイズ・制限' }),
          el('input', { class: 'input mono', value: p.evaluation.specimenLimits, oninput: (e) => { p.evaluation.specimenLimits = e.target.value; saveAll(); } })
        )
      ),
      el('label', { class: 'field' },
        el('span', { class: 'field-label', text: '全体構造・評価機能サマリ' }),
        el('textarea', { rows: 3, class: 'textarea', value: p.summary, oninput: (e) => { p.summary = e.target.value; saveAll(); } })
      )
    ));

    const capGrid = el('div', { class: 'form-grid-2' });
    [
      ['testModes', '評価できる試験項目・動作内容', '例: 圧縮・押抜き荷重試験'],
      ['axes', '動作軸・アクチュエータ構成', '例: Z軸 ボールねじ駆動'],
      ['sensors', '搭載センサ・計測系', '例: ロードセル 50kN 級'],
      ['standards', '関連 JIS / ISO / ASTM 規格', '例: JIS Z 2241'],
    ].forEach(([key, title, ph]) => {
      const sec = el('section', { class: 'card', style: 'display:flex;flex-direction:column' });
      sec.appendChild(el('h2', { class: 'card-title', style: 'font-size:13px;margin-bottom:10px', text: title }));
      const ul = el('ul', { class: 'cap-list', style: 'flex:1' });
      p.evaluation[key].forEach((item, idx) => {
        ul.appendChild(el('li', { class: 'cap-item' },
          el('span', { text: item }),
          el('button', { type: 'button', class: 'btn btn-ghost btn-sm', style: 'color:#dc2626', text: '削除', onclick: () => { p.evaluation[key].splice(idx, 1); saveAll(); renderEvaluationView(container); } })
        ));
      });
      if (p.evaluation[key].length === 0) ul.appendChild(el('li', { class: 'muted-note', text: '未登録' }));
      sec.appendChild(ul);

      const addInput = el('input', { class: 'input', placeholder: ph });
      const doAdd = () => {
        const v = addInput.value.trim();
        if (!v) return;
        p.evaluation[key].push(v);
        saveAll();
        renderEvaluationView(container);
      };
      addInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doAdd(); } });
      sec.appendChild(el('div', { class: 'row-inline' }, addInput, el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '追加', onclick: doAdd })));
      capGrid.appendChild(sec);
    });
    inner.appendChild(capGrid);

    inner.appendChild(el('section', { class: 'card', style: 'display:flex;flex-direction:column;gap:8px' },
      el('h2', { class: 'card-title', text: '遠隔地への追加撮影・実測依頼メモ' }),
      el('textarea', { rows: 3, class: 'textarea', value: p.evaluation.notes, oninput: (e) => { p.evaluation.notes = e.target.value; saveAll(); } }),
      el('p', { class: 'muted-note', text: '最終解析エンジン: ' + p.lastEngineUsed + ' · 最終更新: ' + new Date(p.updatedAt).toLocaleString('ja-JP') })
    ));

    wrap.appendChild(inner);
    container.innerHTML = '';
    container.appendChild(wrap);
  }

  /* ---------------------------------------------------------------
   * Settings View (User AI Engine Selector & LocalStorage Manager)
   * --------------------------------------------------------------- */
  function renderSettingsView(container) {
    const p = activeProject();
    const cfg = state.aiConfig;
    const usage = getLocalStorageUsage();
    const wrap = el('div', { class: 'page-scroll' });
    const inner = el('div', { class: 'page-container', style: 'max-width:960px' });

    inner.appendChild(el('div', { class: 'page-header' },
      el('h1', { text: 'AI解析API選択 ＆ ローカルストレージ管理' }),
      el('p', { text: 'AIを使うかどうか・どのAPIを使うかは利用者の判断で自由に切り替えできます。すべてこのブラウザの localStorage に保存されます。' })
    ));

    const engCard = el('section', { class: 'card', style: 'display:flex;flex-direction:column;gap:10px' });
    engCard.appendChild(el('h2', { class: 'card-title', text: '01. 使用する解析エンジンの選択' }));
    [
      ['local-cv', 'ローカルCV画像解析（オフライン・API不使用）', 'ブラウザ内の明るさエッジ検出のみで自動解析します。外部送信ゼロで動作します。'],
      ['custom-api', '外部AI APIを直接選択・貼り付け（ユーザー判断）', 'OpenAI / Anthropic / Gemini / ローカルOllama 等を選択し、エンドポイントとキーを指定できます。設定はこのブラウザの localStorage のみに保存されます。'],
      ['manual-paste', 'プロンプト出力 ＆ AI回答JSON貼り付け（手動ブリッジ）', 'APIキーを一切入力せず、外部AI画面へプロンプトをコピーし、返ってきたJSONを貼るだけで反映します。'],
    ].forEach(([mode, title, desc]) => {
      engCard.appendChild(el('label', { class: 'radio-card' + (cfg.mode === mode ? ' is-active' : '') },
        el('input', { type: 'radio', name: 'engMode', checked: cfg.mode === mode, onchange: () => { cfg.mode = mode; saveAll(); renderChrome(); renderSettingsView(container); } }),
        el('div', null, el('strong', { text: title }), el('p', { text: desc }))
      ));
    });

    if (cfg.mode === 'custom-api') {
      const sub = el('div', { class: 'sub-panel' });
      const provSel = el('select', { class: 'select' });
      Object.keys(PROVIDER_PRESETS).forEach((k) => provSel.appendChild(el('option', { value: k, text: PROVIDER_PRESETS[k].label })));
      provSel.value = cfg.customProvider;
      provSel.addEventListener('change', () => {
        const info = PROVIDER_PRESETS[provSel.value];
        cfg.customProvider = provSel.value;
        if (info.endpoint) cfg.customEndpoint = info.endpoint;
        if (info.model) cfg.customModel = info.model;
        saveAll();
        renderChrome();
        renderSettingsView(container);
      });
      sub.appendChild(el('div', { class: 'form-grid-2' },
        el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'APIプロバイダ選択' }), provSel),
        el('label', { class: 'field' }, el('span', { class: 'field-label', text: 'モデル名' }), el('input', { class: 'input mono', value: cfg.customModel, oninput: (e) => { cfg.customModel = e.target.value; saveAll(); renderChrome(); } }))
      ));
      sub.appendChild(el('label', { class: 'field' },
        el('span', { class: 'field-label', text: 'エンドポイントURL（貼り付け可）' }),
        el('input', { type: 'url', class: 'input mono', value: cfg.customEndpoint, oninput: (e) => { cfg.customEndpoint = e.target.value; saveAll(); } })
      ));
      const keyRow = el('div', { class: 'row-inline' },
        el('label', { class: 'field', style: 'flex:1' },
          el('span', { class: 'field-label', text: 'API認証トークン（任意・ブラウザ内 localStorage のみに保存）' }),
          el('input', { type: 'password', autocomplete: 'off', class: 'input mono', value: cfg.customApiKey, placeholder: '必要な場合のみ貼り付け', oninput: (e) => { cfg.customApiKey = e.target.value; saveAll(); } })
        ),
        cfg.customApiKey ? el('button', { type: 'button', class: 'btn btn-danger-outline btn-sm', style: 'margin-top:16px', text: 'トークン消去', onclick: () => { cfg.customApiKey = ''; saveAll(); renderSettingsView(container); } }) : null
      );
      sub.appendChild(keyRow);
      sub.appendChild(el('label', { class: 'check-row', style: 'justify-content:flex-start' },
        el('input', { type: 'checkbox', checked: cfg.sendImageToCustomApi, onchange: (e) => { cfg.sendImageToCustomApi = e.target.checked; saveAll(); } }),
        el('span', { text: '選択した外部エンドポイントへ現在の画像データを送信する' })
      ));
      sub.appendChild(el('p', { class: 'muted-note', text: PROVIDER_PRESETS[cfg.customProvider].note }));
      engCard.appendChild(sub);
    }

    // Manual JSON Bridge
    const bridge = el('div', { class: 'sub-panel' });
    bridge.appendChild(el('div', { class: 'panel-title-row' },
      el('strong', { style: 'font-size:12px', text: '手動ブリッジ（プロンプトコピー ＆ JSON貼付反映）' }),
      el('button', {
        type: 'button', class: 'btn btn-outline btn-sm', text: '構造化プロンプトをコピー',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(buildPrompt(p));
            notify('プロンプトをコピーしました。外部AIへ画像と一緒に貼り付けてください。', false);
          } catch (_) {
            notify('クリップボードへのコピーに失敗しました。', true);
          }
        },
      })
    ));
    const pasteArea = el('textarea', {
      rows: 5, class: 'textarea mono', placeholder: '外部AIから返ってきたJSON応答をここに貼り付けて反映してください。', value: state.pasteJson,
      oninput: (e) => { state.pasteJson = e.target.value; },
    });
    bridge.appendChild(pasteArea);
    bridge.appendChild(el('div', null,
      el('button', {
        type: 'button', class: 'btn btn-dark btn-sm', text: '貼り付けたJSONをCAD画面へ反映',
        onclick: () => {
          try {
            const parsed = extractJson(pasteArea.value);
            const updated = applyAiPayload(p, parsed, '手動JSON貼付（外部AI応答）');
            state.projects = state.projects.map((item) => (item.id === p.id ? updated : item));
            state.pasteJson = '';
            saveAll();
            state.activeTab = 'cad';
            render();
            notify('貼り付けたAI解析JSONをCAD画面へ反映しました。', false);
          } catch (err) {
            notify(err.message || 'JSON形式を確認してください。', true);
          }
        },
      })
    ));
    engCard.appendChild(bridge);
    inner.appendChild(engCard);

    // LocalStorage Card
    const stCard = el('section', { class: 'card', style: 'display:flex;flex-direction:column;gap:14px' });
    stCard.appendChild(el('div', { class: 'panel-title-row', style: 'margin:0' },
      el('h2', { class: 'card-title', text: '02. ローカルストレージ管理 ＆ 出力' }),
      el('span', { class: 'mono', style: 'font-size:12px;color:#475569', text: '使用量: ' + (usage.usedBytes / 1024).toFixed(1) + ' KB / 約 5,120 KB (' + usage.percent + '%)' })
    ));
    const fillCls = usage.percent > 85 ? 'is-err' : usage.percent > 60 ? 'is-warn' : 'is-blue';
    stCard.appendChild(el('div', { class: 'progress-track', style: 'margin:0' }, el('div', { class: 'progress-fill ' + fillCls, style: 'width:' + Math.max(2, usage.percent) + '%' })));

    const importInput = el('input', {
      type: 'file', accept: 'application/json,.json', hidden: true,
      onchange: async (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        try {
          const parsed = JSON.parse(await f.text());
          if (!Array.isArray(parsed) || !parsed.length) throw new Error('バックアップJSON形式が不正です。');
          state.projects = parsed;
          state.activeProjectId = parsed[0].id;
          saveAll();
          loadActiveImage(() => render());
          notify(parsed.length + '件のプロジェクトを復元しました。', false);
        } catch (err) {
          notify(err.message || 'JSONの読み込みに失敗しました。', true);
        } finally {
          e.target.value = '';
        }
      },
    });
    stCard.appendChild(el('div', { class: 'btn-group' },
      el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '寸法一覧CSV出力', onclick: () => exportDimensionsCsv(p) }),
      el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: 'CAD図面SVG出力', onclick: () => exportCadBlueprintSvg(p) }),
      el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: '全データJSONバックアップ', onclick: () => { downloadTextFile('kensun_cad_backup_' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(state.projects, null, 2), 'application/json;charset=utf-8'); notify('全プロジェクトをJSON出力しました。', false); } }),
      el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: 'JSON復元インポート', onclick: () => importInput.click() }),
      importInput
    ));

    // Saved Projects
    const pSec = el('div', { class: 'divider-top' });
    pSec.appendChild(el('div', { class: 'panel-title-row' },
      el('strong', { style: 'font-size:12px', text: '保存済みプロジェクト (' + state.projects.length + ')' }),
      el('button', {
        type: 'button', class: 'btn btn-dark btn-sm', text: '＋ 新規プロジェクト',
        onclick: () => {
          const fresh = createEmptyProject();
          fresh.name = '新規遠隔試験機 ' + (state.projects.length + 1);
          state.projects.unshift(fresh);
          state.activeProjectId = fresh.id;
          state.selectedId = null;
          saveAll();
          loadActiveImage(() => render());
          notify('新規プロジェクトを作成しました。', false);
        },
      })
    ));
    state.projects.forEach((proj) => {
      pSec.appendChild(el('div', { class: 'project-list-row' + (proj.id === p.id ? ' is-active' : '') },
        el('div', null,
          el('button', {
            type: 'button', class: 'btn-link', style: 'font-size:12px;font-weight:600;color:#0f172a', text: proj.name,
            onclick: () => { state.activeProjectId = proj.id; state.selectedId = null; saveAll(); loadActiveImage(() => render()); },
          }),
          el('div', { class: 'muted-note', text: (proj.remoteSite || '拠点未入力') + ' · 寸法' + proj.dimensions.length + '件 · ' + new Date(proj.updatedAt).toLocaleDateString('ja-JP') })
        ),
        el('div', { class: 'inline-actions' },
          el('button', {
            type: 'button', class: 'btn btn-outline btn-sm', text: '複製',
            onclick: () => {
              const copy = JSON.parse(JSON.stringify(proj));
              copy.id = 'proj-' + Date.now();
              copy.name = proj.name + ' (コピー)';
              copy.updatedAt = new Date().toISOString();
              state.projects.unshift(copy);
              state.activeProjectId = copy.id;
              saveAll();
              render();
              notify('プロジェクトを複製しました。', false);
            },
          }),
          el('button', { type: 'button', class: 'btn btn-ghost btn-sm', style: 'color:#dc2626', text: '削除', onclick: () => deleteProject(proj.id) })
        )
      ));
    });
    stCard.appendChild(pSec);

    // Reset all
    const rRow = el('div', { class: 'divider-top panel-title-row', style: 'margin:0' },
      el('span', { class: 'muted-note', text: '初期サンプル状態へリセット（保存済み全データを消去）' }),
      !state.confirmClearAll
        ? el('button', { type: 'button', class: 'btn btn-danger-outline btn-sm', text: '全データ初期化', onclick: () => { state.confirmClearAll = true; renderSettingsView(container); } })
        : el('div', { class: 'inline-actions' },
            el('button', {
              type: 'button', class: 'btn btn-danger btn-sm', text: '消去を実行',
              onclick: () => {
                localStorage.removeItem(PROJECTS_KEY);
                localStorage.removeItem(ACTIVE_ID_KEY);
                localStorage.removeItem(AI_CONFIG_KEY);
                const fresh = createSampleProject();
                state.projects = [fresh];
                state.activeProjectId = fresh.id;
                state.aiConfig = Object.assign({}, DEFAULT_AI_CONFIG);
                state.selectedId = null;
                state.confirmClearAll = false;
                saveAll();
                loadActiveImage(() => render());
                notify('ローカルデータを初期化し、サンプルを復元しました。', false);
              },
            }),
            el('button', { type: 'button', class: 'btn btn-outline btn-sm', text: 'キャンセル', onclick: () => { state.confirmClearAll = false; renderSettingsView(container); } })
          )
    );
    stCard.appendChild(rRow);
    inner.appendChild(stCard);

    wrap.appendChild(inner);
    container.innerHTML = '';
    container.appendChild(wrap);
  }

  /* ---------------------------------------------------------------
   * Runner & Global Event Wiring
   * --------------------------------------------------------------- */
  async function runAnalysis() {
    const p = activeProject();
    if (!p.imageDataUrl) {
      notify('先に「写真・動画を開く」から解析する画像を読み込んでください。', true);
      return;
    }
    if (state.aiConfig.mode === 'manual-paste') {
      state.activeTab = 'settings';
      render();
      notify('手動ブリッジモードです。プロンプトをコピーしてJSONを貼り付けてください。', false);
      return;
    }

    state.isAnalyzing = true;
    renderChrome();
    try {
      if (state.aiConfig.mode === 'local-cv') {
        if (!state.imgEl) throw new Error('画像が読み込まれていません。');
        const detected = runLocalCvAutoDetect(state.imgEl, p.calibration, p.imageWidth, p.imageHeight);
        updateProject((prev) => Object.assign({}, prev, {
          updatedAt: new Date().toISOString(),
          dimensions: prev.dimensions.filter((d) => d.kind === 'reference' || d.source !== 'local-cv').concat(detected),
          lastEngineUsed: 'ローカルCV画像解析 (エッジ検出)',
        }));
        state.activeTab = 'cad';
        notify('ローカルCV解析で ' + detected.length + ' 件の寸法・径候補を抽出しました。', false);
      } else if (state.aiConfig.mode === 'custom-api') {
        const payload = await runCustomApi(p, state.aiConfig);
        const updated = applyAiPayload(p, payload, '外部API (' + state.aiConfig.customProvider + ')');
        state.projects = state.projects.map((item) => (item.id === p.id ? updated : item));
        saveAll();
        state.activeTab = 'cad';
        notify('外部API解析が完了し、結果を localStorage へ保存しました。', false);
      }
    } catch (err) {
      notify((err && err.message) || '解析中にエラーが発生しました。', true);
    } finally {
      state.isAnalyzing = false;
      render();
    }
  }

  function render() {
    renderChrome();
    const main = document.getElementById('mainContent');
    if (!main) return;
    cadRefs = null;
    if (state.activeTab === 'cad') renderCadView(main);
    else if (state.activeTab === 'procedure') renderProcedureView(main);
    else if (state.activeTab === 'evaluation') renderEvaluationView(main);
    else renderSettingsView(main);
  }

  function bindGlobalEvents() {
    document.getElementById('brandLink').addEventListener('click', (e) => {
      e.preventDefault();
      state.activeTab = 'cad';
      render();
    });

    document.querySelectorAll('.nav-tab, .mobile-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-tab');
        render();
      });
    });

    const handleMediaFile = async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        if (file.type.startsWith('video/')) {
          clearVideo();
          state.videoFile = file;
          state.videoUrl = URL.createObjectURL(file);
          state.activeTab = 'cad';
          state.mobileDrawer = 'settings';
          render();
          notify('動画を読み込みました。「精度・レイヤ・動画」でフレームを選び計測画像に設定してください。', false);
        } else if (file.type.startsWith('image/')) {
          const { dataUrl, width, height } = await compressImageFile(file, 1280, 0.85);
          clearVideo();
          const proj = createEmptyProject();
          proj.name = file.name.replace(/\.[^.]+$/, '') || '新規試験機写真';
          proj.remoteSite = 'スマホ撮影アップロード';
          proj.imageDataUrl = dataUrl;
          proj.imageWidth = width;
          proj.imageHeight = height;
          state.projects.unshift(proj);
          state.activeProjectId = proj.id;
          state.selectedId = null;
          state.activeTab = 'cad';
          state.activeTool = 'calibrate';
          saveAll();
          loadActiveImage(() => render());
          notify('画像を localStorage に保存しました。既知の基準ゲージを2点タップ/クリックして校正してください。', false);
        } else {
          notify('画像または動画ファイルを選択してください。', true);
        }
      } catch (err) {
        notify((err && err.message) || 'ファイルの読み込みに失敗しました。', true);
      } finally {
        e.target.value = '';
      }
    };

    document.getElementById('btnRunAnalysis').addEventListener('click', runAnalysis);
    const camBtn = document.getElementById('btnCamera');
    if (camBtn) camBtn.addEventListener('click', () => document.getElementById('cameraFileInput').click());
    document.getElementById('btnOpenMedia').addEventListener('click', () => document.getElementById('mediaFileInput').click());
    document.getElementById('btnExportCsv').addEventListener('click', () => exportDimensionsCsv(activeProject()));
    document.getElementById('btnExportSvg').addEventListener('click', () => exportCadBlueprintSvg(activeProject()));
    document.getElementById('toastClose').addEventListener('click', () => { document.getElementById('toastBar').hidden = true; });

    document.getElementById('projectSelect').addEventListener('change', (e) => {
      state.activeProjectId = e.target.value;
      state.selectedId = null;
      state.confirmDeleteToolbar = false;
      saveAll();
      loadActiveImage(() => render());
    });

    const camInput = document.getElementById('cameraFileInput');
    if (camInput) camInput.addEventListener('change', handleMediaFile);
    document.getElementById('mediaFileInput').addEventListener('change', handleMediaFile);
  }

  bindGlobalEvents();
  loadActiveImage(() => render());
})();
