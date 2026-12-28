import { createPoseDetector, loadPoseLib, BONES } from './pose.js';
import { ThrowDetector } from './detector.js';
import { NearMissWatch, missDiag, overflowMissed } from './missed.js';
import { ThrowRecorder } from './recorder.js';
import { analyze, instant, summarize, measurementMethod } from './analyzer.js';
import { FOCUS_OPTIONS, DEFAULT_FOCUS, focusItems, focusSummary, focusKeys } from './focus.js';
import { streamAnalysis } from './gemini.js';
import { putThrow, removeThrow, getThrow, allThrows, listThrows, getThumb, putThumbs, allPresets, getPreset, settings } from './store.js';
import { RANGES, dayKey, filterByDate, dayCounts, neighborDays } from './history-filter.js';
import { initPresetsTab } from './presets-ui.js';
import { PresenceFilter } from './presence.js';
import { compare, selectHistory, TREND_MAX } from './trend.js';
import { EDITION } from './edition.js';
import { createShorts } from './shorts.js';
import { initUi } from './ui.js';
import { RateGovernor, IdleWatch, idleDelay } from './power.js';
import { speak, stopSpeech, unlockSpeech, setVoiceEnabled } from './speech.js';

const $ = (id) => document.getElementById(id);
const PRE_ROLL = 1.0;   // 動き出しの何秒前から保存するか
const POST_ROLL = 1.5;  // 投球終了の何秒後まで保存するか(フォロースルーまで入れる)

const video = $('video');
const overlay = $('overlay');
const octx = overlay.getContext('2d');
const snapCanvas = document.createElement('canvas');
const sctx = snapCanvas.getContext('2d');

let pose = null;
let stream = null;
let recorder = null;
let detector = new ThrowDetector();
let running = false;
let wakeLock = null;

let history = [];        // 姿勢の時系列
let snaps = [];          // 局面画像用のスナップショット {t, data(JPEG base64)}
let lastSnap = 0;
let lastHud = 0;
let lastHudHtml = '';
let state = 'idle';      // idle | recording | analyzing
let detectedStart = 0;
let detectedEnd = null;  // 助走の終わり(検知器が終了を検知した時刻)。リリースを探す範囲の上限に使う
let sessionThrows = 0;   // この撮影で保存した投球の数(暗い画面に出す)
let lastRecord = null;   // 撮影タブに表示中の直近の投球
let openRecord = null;   // 履歴の詳細画面に表示中の投球
let activePreset = null; // 使用中のお手本プリセット(現在の撮影位置と一致するもののみ)
let presetsTab = null;
let presence = new PresenceFilter();
// 認識できなかった動きの調査用(js/missed.js)
let sigLog = [];                     // 毎コマの動き量 {t, s, p(人物の姿勢が取れたか)}
const nearMiss = new NearMissWatch();
let missLock = null;                 // 見逃した動きを残すために、録画を確保しているあいだの情報

// ---------------------------------------------------------------- settings / tabs

const hand = () => settings.get('hand', 'right');
const view = () => (settings.get('view', 'side') === 'rear' ? 'rear' : 'side');
const SENS_LABEL = { strict: '厳しい', normal: '標準', loose: 'ゆるい' };
const REGION_LABEL = { all: '全体', left: '左半分', center: '中央', right: '右半分' };
const region = () => (REGION_LABEL[settings.get('region', 'all')] ? settings.get('region', 'all') : 'all');
const sens = () => (SENS_LABEL[settings.get('sens', 'normal')] ? settings.get('sens', 'normal') : 'normal');
const makeDetector = () => new ThrowDetector({ view: view() });
const VIEW_TIPS = {
  side: 'アプローチに対して真横、全身が映る位置に三脚で固定。前傾・膝・肘・スイングの高さを分析します。',
  rear: 'レーンの延長線上、ボウラーの真後ろに三脚で固定(足元から頭まで、助走の最後まで映る距離)。肩の傾き・腕の通り道・助走のまっすぐさを分析します。'
};

function initSettings() {
  const bind = (id, key, def, prop = 'value') => {
    const el = $(id);
    el[prop] = settings.get(key, def);
    el.addEventListener('change', () => { settings.set(key, el[prop]); onSettingsChanged(); });
  };
  bind('hand', 'hand', 'right');
  bind('voice', 'voice', true, 'checked');
  bind('ai', 'ai', true, 'checked');
  bind('geminiKey', 'geminiKey', '');
  bind('model', 'model', 'gemini-2.5-flash');
  bind('autoDim', 'autoDim', '60');
  bind('autoSleep', 'autoSleep', '300');
  bind('recGate', 'recGate', true, 'checked');
  bind('keepMissed', 'keepMissed', true, 'checked');
  $('handLive').value = hand();
  $('handLive').addEventListener('change', () => { settings.set('hand', $('handLive').value); onSettingsChanged(); });
  bind('view', 'view', 'side');
  $('viewLive').addEventListener('change', () => { settings.set('view', $('viewLive').value); onSettingsChanged(); });
  onSettingsChanged();
}

function initFocusUi() {
  const ids = () => settings.get('focusIds', DEFAULT_FOCUS);
  $('focusBox').innerHTML = FOCUS_OPTIONS.map((o) =>
    `<label class="field check"><input type="checkbox" data-id="${o.id}"> ${esc(o.label)}</label>`).join('');
  $('focusBox').querySelectorAll('input').forEach((el) => {
    el.checked = ids().includes(el.dataset.id);
    el.addEventListener('change', () => {
      const next = FOCUS_OPTIONS.map((o) => o.id).filter((id) => (id === el.dataset.id ? el.checked : ids().includes(id)));
      settings.set('focusIds', next);
      onSettingsChanged();
    });
  });
  $('focusText').value = settings.get('focusText', '');
  $('focusText').addEventListener('change', () => settings.set('focusText', $('focusText').value));
}

function onSettingsChanged() {
  const labels = FOCUS_OPTIONS.filter((o) => settings.get('focusIds', DEFAULT_FOCUS).includes(o.id)).map((o) => o.label);
  $('focusLine').textContent = labels.length ? '重点: ' + labels.join('、') + '(設定タブで変更)' : '重点項目: なし(設定タブで選べます)';
  $('hand').value = hand();
  $('handLive').value = hand();
  $('view').value = view();
  $('viewLive').value = view();
  if (pose) { pose.setSensitivity(sens()); pose.setRegion(region()); }
  $('sens').value = sens();
  $('region').value = region();
  presence.reset();
  $('viewNote').textContent = VIEW_TIPS[view()];
  setVoiceEnabled(settings.get('voice', true));
  loadActivePreset();
  // 撮影位置が変わったら、待機中に限り検知器を作り直す(検知方式が違うため)
  if (detector.view !== view() && state !== 'recording' && state !== 'analyzing') detector = makeDetector();
}

async function loadActivePreset() {
  const items = await allPresets();
  const forView = items.filter((p) => p.view === view());
  const id = settings.get('presetId', '');
  const p = id ? await getPreset(id) : null;
  activePreset = p && p.view === view() ? p : null;
  const sel = $('presetLive');
  sel.innerHTML = '<option value="">なし</option>' +
    forView.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
  sel.value = activePreset ? activePreset.id : '';
}

document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  if (b.dataset.tab === 'history') { thumbFailed.clear(); renderHistory(); }   // 作れなかったサムネイルは、開き直したときにもう一度試す
  if (b.dataset.tab === 'presets') presetsTab.render();
  if (b.dataset.tab === 'live') layoutStage();
}));

// ---------------------------------------------------------------- camera

function layoutStage() {
  const wrap = document.querySelector('.stage-wrap');
  const stage = $('stage');
  const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
  const ww = wrap.clientWidth, wh = wrap.clientHeight;
  if (!ww || !wh) return;
  const ratio = vw / vh;
  let w = ww, h = ww / ratio;
  if (h > wh) { h = wh; w = wh * ratio; }
  stage.style.width = w + 'px';
  stage.style.height = h + 'px';
  stage.style.aspectRatio = 'auto';
  // 大きさが同じなら作り直さない(作り直すと、描いた骨格が消えて、ちらつく。倍率を変えるたびに呼ばれる)
  if (overlay.width !== vw) overlay.width = vw;
  if (overlay.height !== vh) overlay.height = vh;
}
window.addEventListener('resize', layoutStage);
window.addEventListener('orientationchange', () => setTimeout(layoutStage, 300));

async function startCamera() {
  unlockSpeech();
  $('startBtn').disabled = true;
  try {
    setMessage('姿勢推定モデルを読み込み中…');
    if (!pose) pose = await createPoseDetector();
    pose.setSensitivity(sens());
    pose.setRegion(region());
    pose.resetTracking();
    setMessage('カメラを起動中…');
    // 720p で 60fps。iPhone の Safari は、1080p だと 30fps になる(実機で確認)ので、解像度は上げない
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();
    const s = stream.getVideoTracks()[0].getSettings();
    $('fps').textContent = `${video.videoWidth}×${video.videoHeight} ${Math.round(s.frameRate || 0)}fps`;
    layoutStage();
    await setupZoom();

    recorder = new ThrowRecorder(stream);
    recorder.start();
    detector = makeDetector();
    presence = new PresenceFilter();
    history = []; snaps = [];
    sigLog = []; nearMiss.reset(); missLock = null;
    governor.reset(performance.now() / 1000);
    watch.reset(performance.now() / 1000);
    loopGen++;
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 非対応 */ }

    running = true;
    $('startPanel').hidden = true;
    $('stopBtn').hidden = false;
    $('dimBtn').hidden = false;
    sessionThrows = 0;
    setState('idle', '人が映ると自動で待機します');
    schedule(loop);
  } catch (e) {
    console.error(e);
    setMessage('開始できませんでした: ' + (e && e.message ? e.message : e));
    stopCamera();
  } finally {
    $('startBtn').disabled = false;
  }
}

// 撮影の倍率: カメラ自体のズーム(録画にも反映される)。端末が対応している場合だけ表示する
const ZOOM_KEY = 'bf.zoom';

async function applyZoom(v) {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  try {
    await track.applyConstraints({ advanced: [{ zoom: v }] });
    const z = track.getSettings().zoom || v;
    $('zoomVal').textContent = z.toFixed(1) + '×';
    try { localStorage.setItem(ZOOM_KEY, String(v)); } catch { /* 保存できなくても動く */ }
  } catch (e) {
    console.warn('zoom failed', e);
  }
}

async function setupZoom() {
  const field = $('zoomField'), note = $('zoomNote');
  const track = stream.getVideoTracks()[0];
  const cap = track.getCapabilities?.().zoom;
  field.hidden = !cap;
  note.hidden = !!cap;
  if (!cap) {
    note.textContent = 'この端末・ブラウザでは、撮影の倍率を変えられません(カメラを近づけるか離して調整してください)。';
    return;
  }
  const r = $('zoom');
  r.min = cap.min; r.max = cap.max; r.step = cap.step || 0.1;
  let saved = 1;
  try { saved = parseFloat(localStorage.getItem(ZOOM_KEY)) || 1; } catch { /* 既定 */ }
  r.value = Math.min(cap.max, Math.max(cap.min, saved));
  await applyZoom(parseFloat(r.value));
  layoutStage();
}
$('zoom').addEventListener('input', async (e) => {
  await applyZoom(parseFloat(e.target.value));
  layoutStage();
});

function stopCamera() {
  running = false;
  $('zoomField').hidden = true;
  $('zoomNote').hidden = true;
  recorder?.stop();
  recorder = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
  wakeLock?.release?.().catch(() => {});
  wakeLock = null;
  octx.clearRect(0, 0, overlay.width, overlay.height);
  $('startPanel').hidden = false;
  $('stopBtn').hidden = true;
  $('dimBtn').hidden = true;
  setDim(false);
  setState('stopped', '停止中');
}

$('startBtn').addEventListener('click', startCamera);
$('stopBtn').addEventListener('click', stopCamera);
document.addEventListener('visibilitychange', () => { if (document.hidden && running) stopCamera(); });

// ---------------------------------------------------------------- 暗い画面(省電力)
// 撮影中、画面は電池を一番使う。スマホ(有機ELの機種)は、真っ黒の画面だと、ほとんど電力を使わない。
// 撮影・検知・録画は、そのまま続く。画面をタップすると戻る。
let dimmed = false;
function syncDim() {
  if (!dimmed) return;
  $('dimState').textContent = $('stateLabel').textContent;
  $('dimMsg').textContent = $('message').textContent;
  $('dimCount').textContent = `この撮影の投球: ${sessionThrows}`;
}
function setDim(on) {
  dimmed = on && running;
  $('dim').hidden = !dimmed;
  if (dimmed) { syncDim(); } else { lastHud = 0; lastHudHtml = ''; }
}
$('dimBtn').addEventListener('click', () => setDim(true));
$('dim').addEventListener('click', () => setDim(false));

// ---------------------------------------------------------------- frame loop

const schedule = (cb) => (video.requestVideoFrameCallback
  ? video.requestVideoFrameCallback(() => cb())
  : requestAnimationFrame(() => cb()));

// 消費電力: 動きがないあいだは、姿勢推定を間引く(js/power.js)。動きが出たら、すぐ全コマに戻る
const governor = new RateGovernor();
let loopGen = 0;
let motionNow = 0;   // 動きの量 ÷ 開始のしきい値(人物が見えているときだけ)

function loop() {
  if (!running) return;
  const nowMs = performance.now();
  let frame = null;
  const t = nowMs / 1000;
  try { frame = pose.detect(video, nowMs); } catch (e) { console.warn('pose error', e); }
  const person = onFrame(frame, t);
  if (!running) return;
  if (powerSave(t, person, !!frame)) return;   // 休止した
  const cfg = detector.config;
  const sig = detector.view === 'rear' ? cfg.rearStartSlope : cfg.startSpeed;
  motionNow = frame ? Math.abs(detector.signal) / sig : 0;
  const wait = governor.next(t, { active: detector.isActive || state !== 'idle', motion: motionNow });
  const delay = wait > 0 ? idleDelay(wait, performance.now() - nowMs) : 0;
  if (delay > 0) { const gen = loopGen; setTimeout(() => { if (running && gen === loopGen) schedule(loop); }, delay); }  // 停止→開始の直後に、前の撮影の予約が動かないようにする
  else schedule(loop);
}

function onFrame(raw, t) {
  // 人物として自然で、連続して見えているフレームだけを検知・解析に使う(誤検知対策)
  const frame = presence.update(raw, t);
  if (!dimmed) drawPose(raw, !!frame);
  if (frame) {
    history.push(frame);
    if (history.length > 1500) history.splice(0, 500);
  }
  maybeSnapshot(t);

  const ev = detector.process(frame, t);
  if (ev && ev.type === 'started') onStarted(ev.at);
  else if (ev && ev.type === 'ended') onEnded(ev);
  sigLog.push({ t, s: frame ? detector.signal : 0, p: !!frame });
  if (sigLog.length > 3000) sigLog.splice(0, 1000);
  watchNearMiss(t, !!frame);

  if (!dimmed && t - lastHud > 0.15) {
    lastHud = t;
    const ms = frame ? instant(frame, hand(), detector.travelDirection, detector.view, activePreset) : [];
    const html = ms.length ? ms.map(metricRow).join('')
      : (raw ? '人物か確認中…(人以外のものを検出している可能性があります)' : '人物が見つかりません');
    if (html !== lastHudHtml) { lastHudHtml = html; $('liveMetrics').innerHTML = html; }   // 同じ内容なら、画面を作り直さない
    if ($('diag').open) renderDiag(raw);
  }
  return frame;
}

// 人がいない・画面を見ていないときの省電力(js/power.js の IdleWatch)
//   A. 人がいないあいだは録画(動画のエンコード2本)を止める
//   B. 長く人がいなければ、カメラごと休止する(画面のロックも許す)
//   C. しばらく画面に触れなければ、画面を暗くする
const watch = new IdleWatch();
const secSetting = (key, def) => { const v = parseInt(settings.get(key, def), 10); return Number.isFinite(v) && v > 0 ? v : 0; };
document.addEventListener('pointerdown', () => watch.touch(performance.now() / 1000), true);
document.addEventListener('keydown', () => watch.touch(performance.now() / 1000), true);

/**
 * person: 人物の確認が済んだ人が見えている(休止の判断に使う)
 * anyPose: 確認前でも、人らしい姿勢が出ている(録画の再開に使う。プリロールを削らないよう、早めに再開する)
 * 戻り値: 休止したら true
 */
function powerSave(t, person, anyPose) {
  if (person) watch.person(t);
  if (anyPose) watch.seen(t);
  const busy = state !== 'idle' || detector.isActive;
  const d = watch.decide(t, { busy, sleepSec: secSetting('autoSleep', '300'), dimSec: secSetting('autoDim', '60') });
  if (recorder) { if (d.record || !settings.get('recGate', true)) recorder.resume(); else recorder.pause(); }
  if (d.dim && !dimmed) setDim(true);
  if (d.sleep) {
    const min = Math.round(secSetting('autoSleep', '300') / 60);
    stopCamera();
    setMessage(`${min}分間、人が映らなかったので、電池の節約のため撮影を休止しました。「開始」で再開します`);
    speak('撮影を休止しました', true);
    return true;
  }
  return false;
}

function drawPose(frame, confirmed) {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  if (!frame) return;
  const W = overlay.width, H = overlay.height, j = frame.j;
  octx.lineWidth = 3;
  octx.strokeStyle = confirmed ? '#34c759' : 'rgba(160,160,160,.6)'; // 灰色=人物として未確認
  for (const [a, b] of BONES) {
    if (!j[a] || !j[b]) continue;
    octx.beginPath();
    octx.moveTo(j[a].x * W, j[a].y * H);
    octx.lineTo(j[b].x * W, j[b].y * H);
    octx.stroke();
  }
  octx.fillStyle = confirmed ? '#ffd60a' : 'rgba(160,160,160,.6)';
  for (const p of Object.values(j)) {
    octx.beginPath();
    octx.arc(p.x * W, p.y * H, 4, 0, Math.PI * 2);
    octx.fill();
  }
}

// 局面画像は AI の詳細分析(任意)にだけ使う。キーがないときは作らない。動きがないあいだも作らない(JPEG の作成が重い)
function maybeSnapshot(t) {
  if (t - lastSnap < 0.12 || !video.videoWidth) return;
  if (!governor.isFull(t) || !settings.get('geminiKey', '')) return;
  lastSnap = t;
  const w = 640, h = Math.round(w * video.videoHeight / video.videoWidth);
  snapCanvas.width = w;
  snapCanvas.height = h;
  sctx.drawImage(video, 0, 0, w, h);
  snaps.push({ t, data: snapCanvas.toDataURL('image/jpeg', 0.6).split(',')[1] });
  while (snaps.length && snaps[0].t < t - 25) snaps.shift();
}

// ---------------------------------------------------------------- diagnostics

/** 「なぜ検知されないか」を画面で確認できるようにする(診断表示) */
function renderDiag(raw) {
  const d = pose && pose.diag;
  if (!d) return;
  const lines = [`検出された人の数: ${d.people}`];
  if (d.visFail) lines.push(`  肩・腰がはっきり見えない: ${d.visFail}`);
  if (d.implausible) {
    lines.push(`  人物として不自然: ${d.implausible} (${Object.entries(d.reasons).map(([k, v]) => `${k}×${v}`).join(', ')})`);
  }
  lines.push(`分析の対象: ${d.picked ? 'あり' : 'なし'} / 人物の確認: ${presence.stable ? '安定' : `確認中(${presence.times.length}/${presence.minFrames})`}`);
  const th = detector.view === 'rear' ? detector.config.rearStartSlope : detector.config.startSpeed;
  lines.push(`動き量: ${detector.signal.toFixed(3)} / 開始しきい値 ${th.toFixed(3)}${detector.isActive ? ' (投球中)' : ''}`);
  lines.push(`状態: ${$('stateLabel').textContent} / 感度: ${SENS_LABEL[sens()]}`);
  lines.push(`録画: ${recorder && recorder.armed ? '待機録画中' : '停止中(人が映ると再開)'} / 推定: ${governor.isFull(performance.now() / 1000) ? '全コマ' : '間引き中'}`);
  lines.push(`撮影位置: ${view() === 'rear' ? '後方' : '横'} / 人物を探す範囲: ${REGION_LABEL[region()]} / 拡大追跡: ${d.zoomed ? '中' : 'なし'}`);
  $('diagText').textContent = lines.join(String.fromCharCode(10));
}

$('sens').addEventListener('change', () => { settings.set('sens', $('sens').value); onSettingsChanged(); });
$('region').addEventListener('change', () => { settings.set('region', $('region').value); onSettingsChanged(); });

// ---------------------------------------------------------------- throw lifecycle

function setState(s, text) {
  state = s;
  const map = { idle: ['s-good', '待機中'], recording: ['s-rec', '録画中'], analyzing: ['s-busy', '解析中'], stopped: ['s-info', '停止中'] };
  const [cls, label] = map[s] || map.idle;
  $('stateDot').className = 'dot ' + cls;
  $('stateLabel').textContent = label;
  if (text) setMessage(text);
  syncDim();
}
function setMessage(text) { $('message').textContent = text; syncDim(); }

function onStarted(at) {
  missLock = null;   // 見逃しとして確保していた録画は、この投球の録画として使う
  detectedStart = at;
  detectedEnd = null;
  const vs = recorder ? recorder.lock(at - PRE_ROLL) : null;
  if (vs === null) { setState('idle', '録画を開始できませんでした'); return; }
  setState('recording', '投球を検知: 録画中');
}

function onEnded(ev) {
  const at = ev.at;
  if (state !== 'recording') return;
  detectedEnd = ev.stoppedAt ?? at;
  setState('analyzing', '投球終了: 解析中');
  setTimeout(() => finishThrow(at + POST_ROLL), POST_ROLL * 1000);
}

async function finishThrow(endAt) {
  try {
    const rec = recorder ? await recorder.finish() : null;
    if (!rec) { setState('idle', '録画を保存できませんでした'); return; }
    const frames = history.filter((f) => f.t >= rec.videoStart && f.t <= endAt);
    const report = analyze({ frames, hand: hand(), throwStart: detectedStart, throwEnd: detectedEnd, view: detector.view, preset: activePreset });
    report.presetName = activePreset && !report.presetSkipped ? activePreset.name : '';
    if (!report.isValidThrow) {
      if (!settings.get('keepMissed', true)) { setState('idle', '投球として認識できず破棄: ' + report.summary); return; }
      await saveMissed(rec, { kind: 'rejected', reason: report.summary, from: detectedStart, to: endAt, endAt, report });
      setState('idle', '投球として認識できませんでした: ' + report.summary + '(履歴の「未認識」に残しました)');
      return;
    }

    // 直近の投球(同じ撮影位置・利き手)との比較: 改善/悪化と推移の傾向
    // 記録は1件が大きいので、索引で相手を選び、比較に使う件数だけを読む
    const near = (await listThrows()).filter((r) => r.valid && r.view === report.view && r.hand === hand() && r.method === report.method).slice(0, TREND_MAX);
    const past = selectHistory((await Promise.all(near.map((r) => getThrow(r.id)))).filter(Boolean), { view: report.view, hand: hand(), method: report.method });
    const comparison = compare(report, past, report.presetSkipped ? null : activePreset);

    // 直したい点(重点項目): 選んだ項目を最優先で判定し、全体の講評からは重複を除く
    const fItems = focusItems(report, settings.get('focusIds', DEFAULT_FOCUS));
    const general = summarize(report.metrics, focusKeys(fItems));
    const summaryText = [focusSummary(fItems), general].filter(Boolean).join(' ') || report.summary;

    const record = {
      id: crypto.randomUUID(), comparison, focusItems: fItems, generalSummary: general, date: Date.now(), video: rec.blob, mime: rec.blob.type,
      videoStart: rec.videoStart,
      trimStart: Math.max(0, detectedStart - PRE_ROLL - rec.videoStart),
      hand: hand(), view: detector.view, presetName: report.presetName, report, summary: summaryText,
      keyframes: pickKeyframes(report),
      poses: compactPoses(frames, rec.videoStart),
      aiText: '', aiStatus: 'none', aiModel: ''
    };
    await putThrow(record);
    sessionThrows++; syncDim();
    lastRecord = record;
    renderLast();
    // 履歴を開いているあいだに撮れた投球も、すぐ一覧に出す(連続再生中は、見ている順を崩さないよう戻ったときに)
    if ($('tab-history').classList.contains('active')) renderHistory();
    setState('idle', '保存しました。次の投球を待っています');
    speak(summaryText + (comparison.summary ? ' ' + comparison.summary : ''), true);
    if (settings.get('ai', true) && settings.get('geminiKey', '')) runAI(record);
  } catch (e) {
    console.error(e);
    setState('idle', 'エラー: ' + e.message);
  }
}

/** 録画に重ねて再生するための骨格(動画先頭からの秒、座標は小数3桁) */
function compactPoses(frames, t0) {
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return frames.map((f) => ({
    t: r3(f.t - t0),
    j: Object.fromEntries(Object.entries(f.j).map(([k, p]) => [k, [r3(p.x), r3(p.y)]]))
  }));
}

// ---------------------------------------------------------------- 認識できなかった動き(原因の調査用。js/missed.js)

const startThreshold = () => (detector.view === 'rear' ? detector.config.rearStartSlope : detector.config.startSpeed);

/** 投球のような動きがあったのに、検知が開始に気づかなかった場面を拾って残す */
function watchNearMiss(t, posed) {
  if (!settings.get('keepMissed', true)) return;
  const hit = nearMiss.update(t, detector.signal / startThreshold(), {
    active: detector.isActive || state !== 'idle',
    eligible: posed && !missLock && t >= detector.cooldownUntil,
  });
  if (!hit || !recorder) return;
  const rcd = recorder;
  if (rcd.lock(hit.from - PRE_ROLL) === null) return;
  const m = missLock = hit;
  setTimeout(async () => {
    if (missLock !== m) return;   // そのあいだに投球が始まった(録画は投球の側で使う)
    missLock = null;
    try {
      const rec = await rcd.finish();
      if (!rec) return;
      const pct = Math.round(m.peak * 100);
      const reason = m.peak >= 1
        ? `動き量が開始のしきい値を超えましたが、続いた時間が ${detector.config.startSustain} 秒に届かず、投球の開始と判断しませんでした。`
        : `投球のような動きがありましたが、動き量が開始のしきい値の ${pct}% までで、届きませんでした。`;
      await saveMissed(rec, { kind: 'notStarted', reason, from: m.from, to: m.to, endAt: m.to + POST_ROLL });
    } catch (e) { console.warn('未認識の動きを保存できませんでした', e); }
  }, POST_ROLL * 1000);
}

/** 認識できなかった動きを、動画・理由・動き量の推移と一緒に残す(新しい MISSED_MAX 件まで) */
async function saveMissed(rec, { kind, reason, from, to, endAt, report }) {
  const r2 = (v) => Math.round(v * 100) / 100, r3 = (v) => Math.round(v * 1000) / 1000;
  const th = startThreshold();
  const frames = history.filter((f) => f.t >= rec.videoStart && f.t <= endAt);
  const record = {
    id: crypto.randomUUID(), missed: true, missKind: kind, missReason: reason,
    miss: { ...missDiag(sigLog, th, from, to), threshold: th, sens: sens() },
    signals: sigLog.filter((x) => x.t >= rec.videoStart && x.t <= endAt).map((x) => [r2(x.t - rec.videoStart), r3(x.s), x.p ? 1 : 0]),
    date: Date.now(), video: rec.blob, mime: rec.blob.type, videoStart: rec.videoStart,
    trimStart: Math.max(0, from - PRE_ROLL - rec.videoStart),
    hand: hand(), view: detector.view, presetName: '',
    report: report || { isValidThrow: false, view: detector.view, metrics: [], startTime: from, backswingTime: 0, releaseTime: 0, endTime: to, summary: reason },
    summary: reason, focusItems: [], comparison: null, keyframes: [],
    poses: compactPoses(frames, rec.videoStart),
    aiText: '', aiStatus: 'none', aiModel: ''
  };
  await putThrow(record);
  for (const id of overflowMissed(await listThrows())) await removeThrow(id);
  if ($('tab-history').classList.contains('active')) renderHistory();
}

function pickKeyframes(report) {
  const targets = [['動き出し', report.startTime], ['バックスイング頂点', report.backswingTime],
    ['リリース', report.releaseTime], ['フォロースルー', report.releaseTime + 0.35]];
  const out = [];
  for (const [label, t] of targets) {
    let best = null;
    for (const s of snaps) if (!best || Math.abs(s.t - t) < Math.abs(best.t - t)) best = s;
    if (best) out.push({ label, data: best.data });
  }
  return out;
}

// ---------------------------------------------------------------- AI

async function runAI(record) {
  if (record.missed) return;   // 未認識の記録は、分析しない
  const apiKey = settings.get('geminiKey', '');
  if (!apiKey) {
    record.aiStatus = 'failed';
    record.aiText = 'Gemini APIキーが未設定です。設定タブで入力してください。';
    refreshViews(record);
    return;
  }
  const model = settings.get('model', 'gemini-2.5-flash');
  // 重点項目は現在の設定で作り直す(あとから設定を変えて再分析できる)
  record.focusItems = focusItems(record.report, settings.get('focusIds', DEFAULT_FOCUS));
  record.aiStatus = 'pending';
  record.aiText = '';
  record.aiModel = model;
  refreshViews(record);

  const voice = settings.get('voice', true);
  let spoken = false;
  try {
    await streamAnalysis({
      apiKey, model, keyframes: record.keyframes, report: record.report, hand: record.hand, comparison: record.comparison,
      focus: { items: record.focusItems || [], text: settings.get('focusText', '') },
      onText: (text) => {
        record.aiStatus = 'streaming';
        record.aiText += text;
        refreshViews(record);
        // 最初の段落(読み上げ用要約)が出そろったらすぐ読み上げる
        if (voice && !spoken) {
          const i = record.aiText.indexOf('\n\n');
          if (i >= 0) { spoken = true; speak(record.aiText.slice(0, i), false); }
        }
      }
    });
    record.aiStatus = 'done';
    if (voice && !spoken) speak(record.aiText.slice(0, 120), false);
  } catch (e) {
    record.aiStatus = 'failed';
    record.aiText += (record.aiText ? '\n' : '') + '⚠️ AI分析に失敗しました: ' + e.message;
  }
  refreshViews(record);
  await putThrow(record);
}

// ---------------------------------------------------------------- views

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const AI_LABEL = { none: '', pending: 'AI分析 準備中…', streaming: 'AI分析 受信中…', done: 'AI分析', failed: 'AI分析 失敗' };

function metricRow(m) {
  const target = m.target ? `<small>お手本 ${esc(m.target)}</small>` : '';
  return `<div class="row"><span class="dot s-${m.status}"></span>${esc(m.title)}<b>${esc(m.display)}</b>${target}</div>`;
}

function focusHtml(items) {
  if (!items || !items.length) return '';
  const rows = items.map((i) => {
    const detail = i.unavailable
      ? `<p class="advice">${esc(i.unavailable)}</p>`
      : i.metrics.map((m) => `<div class="row"><span class="dot s-${m.status}"></span>${esc(m.title)}<b>${esc(m.display)}</b>` +
        (m.range ? `<small>良い範囲 ${esc(m.range)}</small>` : '') + '</div>' +
        (m.advice ? `<p class="advice">${esc(m.advice)}</p>` : '')).join('');
    return `<div class="focus-item"><b>${esc(i.label)}</b>${detail}</div>`;
  }).join('');
  return `<div class="focus"><p class="muted">重点項目</p>${rows}</div>`;
}

/** 重点項目があるときは、その詳細と「それ以外の講評」を分けて見せる */
function summaryHtml(r) {
  const notes = (r.report && r.report.notes ? r.report.notes : []).map((n) => `<p class="muted">※ ${esc(n)}</p>`).join('');
  if (r.focusItems && r.focusItems.length) {
    return focusHtml(r.focusItems) + (r.generalSummary ? `<p>${esc(r.generalSummary)}</p>` : '') + notes;
  }
  return `<p>${esc(r.summary)}</p>` + notes;
}

const VERDICT = { better: ['cmp-better', '▲ 改善'], worse: ['cmp-worse', '▼ 悪化'], same: ['cmp-same', '＝ 変化なし'] };
const TREND = { improving: '改善傾向', declining: '悪化傾向', flat: '' };

function comparisonHtml(c) {
  if (!c || !c.n) return '';
  const rows = c.items.map((i) => {
    const [cls, label] = VERDICT[i.verdict];
    const trend = TREND[i.trend] ? ` <small>(${TREND[i.trend]})</small>` : '';
    return `<div class="row"><span>${esc(i.title)}</span><b>${esc(i.display)}</b><small>直近${c.n}投 平均 ${esc(i.avgDisplay)}</small><span class="${cls}">${label}</span>${trend}</div>`;
  }).join('');
  return `<div class="cmp"><p class="muted">${esc(c.summary)}</p>${rows}</div>`;
}

function renderLast() {
  const r = lastRecord;
  if (!r) return;
  $('last').className = '';
  $('last').innerHTML = summaryHtml(r) + comparisonHtml(r.comparison) +
    (r.aiStatus !== 'none' ? `<p class="muted">✨ ${AI_LABEL[r.aiStatus]}</p><p class="pre">${esc(r.aiText)}</p>` : '');
}

function refreshViews(record) {
  if (lastRecord && lastRecord.id === record.id) renderLast();
  if (openRecord && openRecord.id === record.id) { renderDetailAi(); $('detailSummary').innerHTML = summaryHtml(record); }
}

const METHOD_LABEL = { '3d': '3D(体の向き基準)', '2d': '2D(画像上)', legacy: '2D(旧記録)' };

// 履歴の一覧は、ショートと同じサムネイルの格子(3列)。各マスには、時刻といいねだけを出す。
// サムネイルは、録画から切り出した小さな画像(リリースの瞬間)。端末(IndexedDB)に覚えて、2回目からは作り直さない
const THUMB_W = 200;
const thumbs = new Map();   // 読み込み済みのサムネイル {id: dataURL}
const thumbFailed = new Set();
const once = (el, ev, ms = 5000) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('timeout ' + ev)), ms);
  el.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true });
});
async function makeThumb(r) {
  const url = URL.createObjectURL(r.video);
  const v = document.createElement('video');
  try {
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    await once(v, 'loadedmetadata');
    const rel = r.report && r.report.releaseTime - r.videoStart;
    let t = Number.isFinite(rel) && !r.missed ? rel : (r.trimStart || 0) + (r.missed ? 1.5 : 0.5);
    if (Number.isFinite(v.duration)) t = Math.min(t, Math.max(0, v.duration - 0.05));
    v.currentTime = Math.max(0, t);
    await once(v, 'seeked');
    const k = THUMB_W / (v.videoWidth || THUMB_W);
    const cv = document.createElement('canvas');
    cv.width = THUMB_W; cv.height = Math.round((v.videoHeight || 1) * k);
    cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
    return cv.toDataURL('image/jpeg', 0.6);
  } finally {
    v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url);
  }
}
/** 以前の版で localStorage に置いたサムネイルを移す(1回だけ。localStorage は約5MBまでで、溢れると設定やいいねまで保存できなくなる) */
async function migrateThumbs() {
  const old = settings.get('thumbs', null);
  if (!old) return;
  try { await putThumbs(old); } catch (e) { console.warn('サムネイルを移せませんでした(作り直します)', e); }
  settings.remove('thumbs');
}
async function loadThumb(id) {
  if (!thumbs.has(id)) {
    const data = await getThumb(id).catch(() => null);
    if (data) thumbs.set(id, data);
  }
  return thumbs.get(id) || '';
}
// サムネイルは、画面に近いマスの分だけを、1枚ずつ用意する
const thumbQueue = new Set();
let thumbBusy = false;
const thumbWatch = new IntersectionObserver((entries) => {
  for (const e of entries) thumbQueue[e.isIntersecting ? 'add' : 'delete'](e.target.dataset.id);
  fillThumbs();
}, { root: document.querySelector('main'), rootMargin: '400px 0px' });
async function fillThumbs() {
  if (thumbBusy) return;
  thumbBusy = true;
  while (thumbQueue.size) {
    const id = thumbQueue.values().next().value;
    thumbQueue.delete(id);
    if (thumbFailed.has(id)) continue;
    try {
      let data = await loadThumb(id);
      if (!data) {
        const r = await getThrow(id);
        if (!r) continue;
        data = await makeThumb(r);
        thumbs.set(id, data);
        putThumbs({ [id]: data }).catch((e) => console.warn('サムネイルを保存できませんでした', e));
      }
      const cell = $('historyList').querySelector(`.cell[data-id="${id}"]`);
      if (cell) { cell.querySelector('img').src = data; thumbWatch.unobserve(cell); }
    } catch (e) { thumbFailed.add(id); console.warn('thumbnail failed', id, e); }
  }
  thumbBusy = false;
}

const dayLabel = (d) => new Date(d).toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' });
const timeLabel = (d) => new Date(d).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

// いいねは、投球の記録(動画を含む)とは別に、この端末(localStorage)に { id: true } で持つ。
// 記録に書くと、いいねのたびに動画ごと記録を書き直すことになり、iPhone の Safari では、再生中の動画が壊れる(再生されなくなる)ことがある。
const likes = () => settings.get('likes', {}) || {};
const isLiked = (id) => likes()[id] === true;
const withLike = (r) => { if (r) r.liked = isLiked(r.id); return r; };
const getThrowL = async (id) => withLike(await getThrow(id));
/** 以前の版で記録に書いた、いいねを引き継ぐ(1回だけ。記録は書き直さない) */
async function migrateLikes() {
  if (settings.get('likesMoved', false)) return;
  const map = likes();
  for (const r of await listThrows()) if (r.liked) map[r.id] = true;
  settings.set('likes', map);
  settings.set('likesMoved', true);
}

const PAGE = 60;            // 一度に並べるマスの数。続きは、下までスクロールしたときに足す
let dateFilter = 'all';     // 日付の絞り込み。開き直したら「すべて」に戻す(新しい投球が隠れたままにならないように)
let shownItems = [];        // 絞り込んだあとの全件
let shownCount = 0;         // そのうち、並べた数
let shownKey = '';
let historyRun = 0;
const moreWatch = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) appendCells(PAGE); },
  { root: document.querySelector('main'), rootMargin: '800px 0px' });

async function renderHistory() {
  const run = ++historyRun;   // 続けて呼ばれたら、最後の1回だけを描く
  const list = $('historyList');
  try {
    if (!list.children.length) list.innerHTML = '<p class="muted list-note">読み込み中…</p>';
    const progress = (i, n) => {
      const note = list.querySelector('.list-note');
      if (note && n > 5) note.textContent = `履歴を整理しています… ${i} / ${n}(初回だけ)`;
    };
    const all = await listThrows(progress);
    await migrateLikes();
    await migrateThumbs();
    if (run === historyRun) drawHistory(all.map(withLike));
  } catch (e) {
    console.error(e);
    if (run !== historyRun) return;
    list.innerHTML = `<p class="list-note">履歴を読み込めませんでした。録画は消えていません。<br><span class="muted">${esc(e && e.message ? e.message : e)}</span><br><button class="small" id="historyRetry">もう一度読み込む</button></p>`;
    $('historyRetry').addEventListener('click', () => { list.innerHTML = ''; renderHistory(); });
  }
}

function drawHistory(all) {
  const list = $('historyList');
  const throws = all.filter((r) => !r.missed), missed = all.filter((r) => r.missed);   // 未認識(調査用)は、ふだんの一覧に混ぜない
  local.onHistory(throws);
  const alive = new Set(all.map((r) => r.id));
  const lk = likes();
  if (Object.keys(lk).some((id) => !alive.has(id))) settings.set('likes', Object.fromEntries(Object.entries(lk).filter(([id]) => alive.has(id))));   // 消した投球の分は捨てる
  for (const id of [...thumbs.keys()]) if (!alive.has(id)) thumbs.delete(id);
  const nLiked = throws.filter((r) => r.liked).length;
  const missedOnly = settings.get('missedOnly', false) === true && missed.length > 0;
  const likedOnly = !missedOnly && settings.get('likedOnly', false) === true;
  $('likedOnly').checked = likedOnly;
  $('missedOnly').checked = missedOnly;
  $('missedChip').hidden = !missed.length;
  $('likedCount').textContent = nLiked ? `(${nLiked}件)` : '';
  $('missedCount').textContent = missed.length ? `(${missed.length}件)` : '';
  const base = missedOnly ? missed : likedOnly ? throws.filter((r) => r.liked) : throws;
  if (!(dateFilter in RANGES) && !all.some((r) => dayKey(r.date) === dateFilter)) dateFilter = 'all';   // その日の投球を全部消したとき
  drawDateBar(base, all.length > 0);
  shownItems = filterByDate(base, dateFilter);
  historyIds = shownItems.map((r) => r.id); // 連続再生は、ここに出ている順(絞り込み中は、絞り込んだ投球だけ)

  const key = [dateFilter, likedOnly, missedOnly].join();
  const want = key === shownKey ? Math.max(PAGE, shownCount) : PAGE;   // 同じ絞り込みの描き直しでは、並べた数(スクロール位置)を保つ
  shownKey = key; shownCount = 0;
  thumbWatch.disconnect(); moreWatch.disconnect(); thumbQueue.clear();
  if (!shownItems.length) {
    list.innerHTML = base.length ? '<p class="muted list-note">この期間の投球はありません</p>'
      : `<p class="muted grid-note">${throws.length ? 'いいねした投球はまだありません' : 'まだ投球がありません'}</p>`;
    return;
  }
  list.innerHTML = '<div class="more"></div>';
  appendCells(want);
}

/** 続きのマスを足す */
function appendCells(n) {
  const more = $('historyList').querySelector('.more');
  if (!more) return;
  const from = shownCount, part = shownItems.slice(from, from + n);
  const perDay = new Map(dayCounts(shownItems));
  let day = from ? dayKey(shownItems[from - 1].date) : '', html = '';
  for (const r of part) {
    const d = dayKey(r.date);
    if (d !== day) { day = d; html += `<h3 class="day-head">${esc(dayLabel(r.date))} <span class="muted">${perDay.get(d)}投</span></h3>`; }
    const th = thumbs.get(r.id);
    html += `<div class="cell" data-id="${r.id}" role="button" tabindex="0">` +
      `<img alt="" ${th ? `src="${th}"` : ''}>` +
      `<span class="cell-time">${esc(timeLabel(r.date))}</span>` +
      (r.missed ? '<span class="cell-miss">未認識</span></div>'
        : `<button class="cell-like${r.liked ? ' on' : ''}" aria-label="いいね" aria-pressed="${!!r.liked}">${r.liked ? '♥' : '♡'}</button></div>`);
  }
  more.insertAdjacentHTML('beforebegin', html);
  shownCount += part.length;
  for (const c of [...$('historyList').querySelectorAll('.cell')].slice(from)) if (!thumbs.has(c.dataset.id)) thumbWatch.observe(c);
  moreWatch.disconnect();
  if (shownCount < shownItems.length) moreWatch.observe(more);   // 見張り直すと、まだ画面の近くにあれば、もう一度呼ばれる
  else more.remove();
}

function drawDateBar(base, show) {
  $('dateBar').hidden = !show;
  const days = dayCounts(base);
  const opt = (v, label, n) => `<option value="${v}">${esc(label)}(${n}投)</option>`;
  const list = dateFilter in RANGES || days.some(([d]) => d === dateFilter) ? days
    : [...days, [dateFilter, 0]].sort((a, b) => (a[0] < b[0] ? 1 : -1));   // 選んでいる日が、いいねの絞り込みで0件になっても、選択肢に残す
  $('dateFilter').innerHTML = Object.entries(RANGES).map(([v, l]) => opt(v, l, filterByDate(base, v).length)).join('') +
    `<optgroup label="日付">${list.map(([d, n]) => opt(d, dayLabel(d + 'T00:00'), n)).join('')}</optgroup>`;
  $('dateFilter').value = dateFilter;
  $('dateFilter').classList.toggle('on', dateFilter !== 'all');
  const { older, newer } = neighborDays(days, dateFilter);
  $('dayOlder').disabled = !older; $('dayOlder').dataset.day = older || '';
  $('dayNewer').disabled = !newer; $('dayNewer').dataset.day = newer || '';
}
function setDateFilter(v) {
  dateFilter = v;
  document.querySelector('main').scrollTop = 0;
  renderHistory();
}
$('dateFilter').addEventListener('change', () => setDateFilter($('dateFilter').value));
for (const id of ['dayOlder', 'dayNewer']) $(id).addEventListener('click', () => { if ($(id).dataset.day) setDateFilter($(id).dataset.day); });

$('historyList').addEventListener('click', async (e) => {
  const cell = e.target.closest('.cell');
  if (!cell) return;
  const btn = e.target.closest('.cell-like');
  if (btn) {
    const on = !btn.classList.contains('on');
    btn.classList.toggle('on', on); btn.textContent = on ? '♥' : '♡'; btn.setAttribute('aria-pressed', String(on));
    await setLiked(cell.dataset.id, on);
    const n = Object.keys(likes()).length;
    $('likedCount').textContent = n ? `(${n}件)` : '';
    return;
  }
  shorts.open(cell.dataset.id);   // 選ぶと、動画の連続再生。分析結果は、そこの「詳細」から
});

let detailUrl = null;   // 「動画を保存」用
let historyIds = []; // 履歴の表示順(上下スワイプで前後の投球へ移るのに使う)

/** 履歴の詳細: 再生位置に合わせて、検出した骨格と局面名を録画に重ねる。検出できていない瞬間は赤く表示する。 */
function drawOverlay(cv, v, r) {
  const c = cv.getContext('2d');
  c.clearRect(0, 0, cv.width, cv.height);
  if (r && r.poses && $('detailPose').checked && cv.width > 0) {
    const t = v.currentTime;
    let best = null, bd = Infinity;
    for (const f of r.poses) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
    const W = cv.width, H = cv.height;
    const u = Math.max(W / 640, 1);
    c.font = `${16 * u}px sans-serif`;
    if (best && bd <= 0.15) {
      const j = best.j;
      c.lineWidth = 3 * u;
      c.strokeStyle = '#34c759';
      for (const [a, b] of BONES) {
        if (!j[a] || !j[b]) continue;
        c.beginPath(); c.moveTo(j[a][0] * W, j[a][1] * H); c.lineTo(j[b][0] * W, j[b][1] * H); c.stroke();
      }
      c.fillStyle = '#ffd60a';
      for (const p of Object.values(j)) { c.beginPath(); c.arc(p[0] * W, p[1] * H, 4 * u, 0, Math.PI * 2); c.fill(); }
    } else {
      c.fillStyle = '#ff453a';
      c.fillText('骨格: 検出なし', 12 * u, 24 * u);
    }
    const rep = r.report;
    if (rep) {
      const back = rep.backswingTime - r.videoStart, rel = rep.releaseTime - r.videoStart;
      let label = '';
      if (Math.abs(t - back) < 0.12) label = 'バックスイング頂点';
      else if (Math.abs(t - rel) < 0.12) label = 'リリース';
      else if (t > rel && t < rel + 1.5) label = 'フォロースルー区間';
      if (label) { c.fillStyle = '#ffd60a'; c.fillText(label, 12 * u, 48 * u); }
    }
  }
}
// ---------------------------------------------------------------- 版ごとの機能
// 一般公開版('public')は、ここに何も足さない。ローカル版('local')だけ、開発用の機能(local フォルダ)を読み込む。
let local = { tag: () => '', onHistory() {}, onDetail() {} };
if (EDITION === 'local') {
  import('./local/index.js').then((mod) => {
    local = mod.initLocal({ $, allThrows: async () => (await allThrows()).filter((r) => !r.missed), putThrow, settings, getOpenRecord: () => openRecord, renderHistory });
    renderHistory();
  }).catch((e) => console.error('ローカル版の機能を読み込めませんでした', e));
}

/**
 * 分析結果を開く。動画は、連続再生の動画をそのまま左上に縮めて使う(js/shorts.js)。
 * mini: 縮めた動画の大きさ。左上の枠(.mini-slot)を、この大きさにする
 */
async function openDetail(id, mini) {
  if (mini) { $('detail').style.setProperty('--mini-w', mini.w + 'px'); $('detail').style.setProperty('--mini-h', mini.h + 'px'); }
  $('detail').scrollTop = 0;
  $('detail').hidden = false;   // 枠の位置を、すぐ測れるように先に出す
  const r = await getThrowL(id);
  if (!r) return;
  if (detailUrl) { URL.revokeObjectURL(detailUrl); detailUrl = null; }
  stopSpeech();
  openRecord = r;
  const pos = historyIds.indexOf(r.id);
  $('detailPos').textContent = pos >= 0 ? `${pos + 1} / ${historyIds.length}` : '';
  $('detail').scrollTop = 0;
  reflectDetailLike();
  local.onDetail(r);
  $('detailTitle').textContent = new Date(r.date).toLocaleString('ja-JP') + (r.view === 'rear' ? '(後方)' : '(側面)') + (r.missed ? ' / 未認識' : '') + (r.presetName ? ` / お手本: ${r.presetName}` : '');
  $('detail').classList.toggle('is-missed', !!r.missed);
  if (r.missed) renderMissedDetail(r);
  else renderThrowDetail(r);
  detailUrl = URL.createObjectURL(r.video);
  const ext = (r.mime || '').includes('mp4') ? 'mp4' : 'webm';
  $('dlBtn').href = detailUrl;
  $('dlBtn').download = `throw-${new Date(r.date).toISOString().replace(/[:.]/g, '-')}.${ext}`;
}

const MISS_KIND = {
  rejected: '検知は投球の開始と終了に気づきましたが、撮影後の分析で、投球ではないと判断しました。',
  notStarted: '検知が、投球の開始に気づきませんでした。',
};
/** 未認識の記録: 理由と、原因を調べるための数値(動き量の最大・姿勢が取れた割合など) */
function renderMissedDetail(r) {
  const m = r.miss || {};
  $('detailSummary').innerHTML = `<p><b>${esc(MISS_KIND[r.missKind] || '投球として認識できませんでした。')}</b></p><p>${esc(r.missReason || '')}</p>`;
  const rows = [
    ['動き量の最大', Number.isFinite(m.peak) ? `開始のしきい値の ${Math.round(m.peak * 100)}%` : '—'],
    ['姿勢が取れたコマ', m.total ? `${m.posed} / ${m.total}(${Math.round((m.posed / m.total) * 100)}%)` : '—'],
    ['姿勢が途切れた最長', Number.isFinite(m.longestGap) ? `${m.longestGap.toFixed(2)} 秒` : '—'],
    ['感度', SENS_LABEL[m.sens] || '—'],
  ];
  $('detailMetrics').innerHTML = rows.map(([k, v]) => `<div class="row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') +
    '<p class="muted">投球として認識できなかったため、フォームの計測値はありません。</p>';
  $('detailCmp').innerHTML = '';
  $('detailDiag').textContent = `種類: ${r.missKind} / 撮影位置: ${r.view === 'rear' ? '後方' : '側面'} / 開始のしきい値 ${m.threshold ?? '—'} / 動き量の記録 ${(r.signals || []).length} コマ`;
}

function renderThrowDetail(r) {
  $('detailMetrics').innerHTML = r.report.metrics.map((m) =>
    metricRow(m) + (m.advice ? `<p class="advice">${esc(m.advice)}</p>` : '')).join('');
  $('detailSummary').innerHTML = summaryHtml(r);
  $('detailCmp').innerHTML = comparisonHtml(r.comparison) || '<p class="muted">比較できる過去の投球がありませんでした。</p>';
  renderDetailAi();

  // 測定方式は、診断情報(diag)のない古い記録でも必ず出す
  const d = r.report && r.report.diag;
  $('detailDiag').textContent = `測定方式: ${METHOD_LABEL[measurementMethod(r.report)]}` + (d
    ? ` / 解析に使えたフレーム ${d.samples}(補間 ${d.interpolated}) / リリース後 ${d.afterRelease}フレーム(${d.afterSpan.toFixed(2)}秒) → フォロースルー: ` +
      (d.followMeasured ? '測定できました' : '測れませんでした(リリース後の腕を十分に検出できていません)')
    : '(この記録には解析の詳細がありません)');
}

function renderDetailAi() {
  const r = openRecord;
  if (!r) return;
  $('detailModel').textContent = r.aiModel || '';
  $('detailAi').textContent = r.aiStatus === 'none' && !r.aiText ? '未実行' : r.aiText;
  $('reAi').disabled = !!r.missed || r.aiStatus === 'pending' || r.aiStatus === 'streaming';
}

/** 分析結果の画面を隠す(動画は、連続再生の側にある) */
function hideDetail() {
  if ($('detail').hidden) return;
  $('detail').hidden = true;
  if (detailUrl) URL.revokeObjectURL(detailUrl);
  detailUrl = null;
  openRecord = null;
  stopSpeech();
}
/** 詳細を閉じる。back が true なら、縮めた動画を元の大きさに戻す。false なら(削除したとき)、履歴まで戻る */
function closeDetail(back = true) {
  hideDetail();
  if (back) shorts.restore();
  else shorts.close(() => renderHistory());
}

$('detailClose').addEventListener('click', () => closeDetail(true));

// 縦スワイプの連続再生(YouTube ショートと同じ操作)。履歴のマスを選ぶと開く。「詳細」で分析結果へ、「戻る」で履歴へ
/** いいねの保存。投球の記録(動画)には触れない(上の likes を参照) */
async function setLiked(id, on) {
  const map = likes();
  if (on) map[id] = true; else delete map[id];
  settings.set('likes', map);
  if (openRecord && openRecord.id === id) { openRecord.liked = !!on; reflectDetailLike(); }
  if (shorts.isOpen) shorts.syncLike(id, !!on);
}
function reflectDetailLike() {
  const on = !!(openRecord && openRecord.liked);
  $('detailLike').classList.toggle('on', on);
  $('detailLike').textContent = on ? '♥' : '♡';
  $('detailLike').setAttribute('aria-pressed', String(on));
}
$('detailLike').addEventListener('click', () => { if (openRecord) setLiked(openRecord.id, !openRecord.liked); });
// 絞り込み(いいね / 未認識)は、どちらか一方だけ
$('likedOnly').addEventListener('change', () => { settings.set('likedOnly', $('likedOnly').checked); if ($('likedOnly').checked) settings.set('missedOnly', false); renderHistory(); });
$('missedOnly').addEventListener('change', () => { settings.set('missedOnly', $('missedOnly').checked); if ($('missedOnly').checked) settings.set('likedOnly', false); renderHistory(); });

const shorts = createShorts({
  root: $('shorts'),
  getThrow: getThrowL,
  getIds: () => historyIds,
  draw: drawOverlay,
  describe: (r) => ({
    title: new Date(r.date).toLocaleString('ja-JP'),
    sub: (r.view === 'rear' ? '後方' : '側面') + (r.missed ? ' / 未認識: ' + (r.missReason || '') : '') + (r.presetName ? ` / お手本: ${r.presetName}` : ''),
  }),
  getPose: () => $('detailPose').checked,
  setPose: (on) => { $('detailPose').checked = on; },
  setLiked,
  getPoster: (id) => {
    const i = historyIds.indexOf(id);
    for (const x of historyIds.slice(Math.max(0, i - 4), i + 5)) loadThumb(x);   // 前後の分を先に読んでおく
    return thumbs.get(id) || '';
  },
  onExit: () => renderHistory(),
  onDetail: (id, mini) => openDetail(id, mini),
  onRestore: () => hideDetail(),
  getMiniSlot: () => document.querySelector('#detail .mini-slot'),
});
$('reAi').addEventListener('click', () => { if (openRecord) runAI(openRecord); });
$('speakBtn').addEventListener('click', () => {
  if (!openRecord) return;
  unlockSpeech();
  const text = openRecord.aiText || openRecord.summary;
  speak(text.split('\n\n')[0], true);
});
$('delBtn').addEventListener('click', async () => {
  if (!openRecord || !confirm('この投球を削除しますか？')) return;
  await removeThrow(openRecord.id);
  if (lastRecord && lastRecord.id === openRecord.id) { lastRecord = null; $('last').textContent = '投球するとここに結果が出ます。'; }
  closeDetail(false);
});

$('presetLive').addEventListener('change', () => { settings.set('presetId', $('presetLive').value); loadActivePreset(); presetsTab.render(); });
presetsTab = initPresetsTab({ onChanged: loadActivePreset });
initFocusUi();
initSettings();
initUi();
loadPoseLib().catch((e) => console.warn(e));   // カメラの開始を待たせないよう、先に読み始める
