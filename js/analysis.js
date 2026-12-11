// ══════════════════════════════════════════════════════════
// analysis.js — VBJump Pro — versione stabile
// ══════════════════════════════════════════════════════════

const videoEl  = document.getElementById('videoEl');
const canvas   = document.getElementById('outputCanvas');
const ctx      = canvas.getContext('2d');
const chartC   = document.getElementById('heightChart');
const chartCtx = chartC.getContext('2d');

let pose = null, poseLoaded = false, analyzing = false, rafId = null;
let frameCount = 0;
let slowMoFactor = 1.0;
let correctionFactor = 1.0;

// ── Calibrazione oggetto riferimento ─────────────────────
let refCalibMode  = false;
let refPoint1     = null;
let refPoint2     = null;
let cmPerNormUnit = null;
let refObjectCm   = 100;

// ── Baseline ─────────────────────────────────────────────
let baselineY            = null;
let baselineYSamples     = [];
let baselineBuffer       = [];
let baselineAnkleY       = null;
let baselineAnkleSamples = [];
let baselineHeadY        = null;
let headYSamples         = [];
let athleteHeightNorm    = null;
const BL_FRAMES          = 50;

// ── EMA ──────────────────────────────────────────────────
let hipYSmoothed  = null;
let headYSmoothed = null;
const EMA_ALPHA   = 0.20;

// ── Jump detection ────────────────────────────────────────
const AIR_THRESH_INIT = 0.014;
const AIR_THRESH_GAME = 0.010;
let   AIR_THRESH      = AIR_THRESH_INIT;
const MIN_AIR_FRAMES  = 2;
const MIN_VIS         = 0.4;
let lostFrames        = 0;
const MAX_LOST        = 8;

let maxJumpH = 0, curJumpH = 0, jumpPeakNorm = 0;
let jumpCount = 0, isInAir = false, jumpAirFrames = 0;
let jumpHistory = [], jumpListData = [];
let flightStartTime = null, lastFlightMs = 0, maxFlightMs = 0;
let hipXHistory = [], lastApproachSpd = 0;

// ── Tempo di volo (metodo principale) ────────────────────
// Altezza = g·t²/8: non dipende da distanza della camera né da calibrazioni.
// Il volo si misura sulle punte dei piedi (landmark 31/32): decollo quando
// il piede più basso si stacca dal suolo, atterraggio quando lo ritocca.
const G_ACC          = 9.81;
let heightMethod     = localStorage.getItem('vbjump_method') || 'flight';
let frameT           = 0;      // tempo video del frame inviato a MediaPipe
let footTrack        = [];     // [{t, y}] posizione verticale del piede più basso
let baselineFootY    = null;
let baselineFootSamples = [];
let lastJumpMethod   = null;
let sessionMethods   = new Set();

// ─────────────────────────────────────────────────────────
// FILE INPUT
// ─────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', function() {
  const fi = document.getElementById('fileInput');
  if (fi) fi.addEventListener('change', e => { if(e.target.files[0]) handleFile(e.target.files[0]); });

  const dz = document.getElementById('dropZone');
  if (dz) {
    dz.addEventListener('dragover',  e => { e.preventDefault(); dz.classList.add('drag-over'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
    dz.addEventListener('drop', e => {
      e.preventDefault(); dz.classList.remove('drag-over');
      if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
    });
  }
});

function handleFile(file) {
  if (!file) return;
  const url = URL.createObjectURL(file);
  resetState();
  videoEl.src = url;
  videoEl.load();
  document.getElementById('uploadWrap').style.display = 'none';
  document.getElementById('videoWrap').style.display  = 'block';
  setStatus('✅ Video caricato. Seleziona framerate e premi AVVIA.', '');
}

// ─────────────────────────────────────────────────────────
// CALIBRAZIONE OGGETTO RIFERIMENTO
// ─────────────────────────────────────────────────────────
function startRefCalib() {
  if (!videoEl.src || videoEl.src === window.location.href) {
    showToast('Carica prima un video'); return;
  }
  const inp = document.getElementById('refObjectCmInput');
  refObjectCm   = inp ? (parseInt(inp.value) || 100) : 100;
  refCalibMode  = true;
  refPoint1     = null;
  refPoint2     = null;
  cmPerNormUnit = null;
  videoEl.pause();

  // Disegna frame corrente sul canvas — altrimenti è nero
  canvas.width  = videoEl.videoWidth  || 640;
  canvas.height = videoEl.videoHeight || 360;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'rgba(7,8,13,0.80)';
  ctx.fillRect(8, 8, 270, 38);
  ctx.fillStyle = '#ffd166';
  ctx.font = 'bold 11px JetBrains Mono,monospace';
  ctx.fillText('👆 TOCCA IL PUNTO PIÙ ALTO', 18, 31);

  canvas.style.cursor = 'crosshair';
  canvas.onclick      = onCanvasCalibClick;
  canvas.ontouchend   = onCanvasTouchCalib;
  setStatus('👆 Tocca il punto PIÙ ALTO dell\'oggetto nel video', 'run');
  showToast('Tocca il punto più ALTO dell\'oggetto');
}

function onCanvasCalibClick(e) {
  if (!refCalibMode) return;
  const rect = canvas.getBoundingClientRect();
  handleCalibPoint((e.clientY - rect.top) / rect.height);
}

function onCanvasTouchCalib(e) {
  if (!refCalibMode) return;
  e.preventDefault();
  const rect  = canvas.getBoundingClientRect();
  const touch = e.changedTouches[0];
  handleCalibPoint((touch.clientY - rect.top) / rect.height);
}

function handleCalibPoint(yNorm) {
  if (!refPoint1) {
    refPoint1 = yNorm;
    // Ridisegna frame + linea punto 1
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const y1 = yNorm * canvas.height;
    ctx.beginPath(); ctx.strokeStyle='#00e8b0'; ctx.lineWidth=2; ctx.setLineDash([4,3]);
    ctx.moveTo(0,y1); ctx.lineTo(canvas.width,y1); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle='rgba(0,232,176,0.2)'; ctx.fillRect(0,y1-2,canvas.width,4);
    ctx.fillStyle='#00e8b0'; ctx.font='bold 11px JetBrains Mono,monospace';
    ctx.fillText('▲ PUNTO 1', 8, y1-6);
    ctx.fillStyle='rgba(7,8,13,0.80)'; ctx.fillRect(8,8,270,38);
    ctx.fillStyle='#ffd166'; ctx.font='bold 11px JetBrains Mono,monospace';
    ctx.fillText('👆 TOCCA IL PUNTO PIÙ BASSO', 18, 31);
    setStatus('👆 Ora tocca il punto PIÙ BASSO dell\'oggetto', 'run');
    showToast('Tocca il punto più BASSO dell\'oggetto');
  } else {
    refPoint2 = yNorm;
    const dist = Math.abs(refPoint2 - refPoint1);
    if (dist < 0.02) {
      showToast('❌ Punti troppo vicini, riprova');
      refPoint1 = null; refPoint2 = null;
      // Ridisegna per ricominciare
      ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      ctx.fillStyle='rgba(7,8,13,0.80)'; ctx.fillRect(8,8,270,38);
      ctx.fillStyle='#ffd166'; ctx.font='bold 11px JetBrains Mono,monospace';
      ctx.fillText('👆 TOCCA IL PUNTO PIÙ ALTO', 18, 31);
      setStatus('👆 Tocca il punto PIÙ ALTO dell\'oggetto', 'run');
      return;
    }
    cmPerNormUnit = refObjectCm / dist;
    refCalibMode  = false;
    canvas.style.cursor = '';
    canvas.onclick    = null;
    canvas.ontouchend = null;
    // Disegna linea punto 2 e conferma
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    const y1 = refPoint1 * canvas.height;
    const y2 = yNorm * canvas.height;
    [y1,y2].forEach((y,i) => {
      ctx.beginPath(); ctx.strokeStyle='#00e8b0'; ctx.lineWidth=2; ctx.setLineDash([4,3]);
      ctx.moveTo(0,y); ctx.lineTo(canvas.width,y); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle='#00e8b0'; ctx.font='bold 10px JetBrains Mono,monospace';
      ctx.fillText(i===0?'▲ TOP':'▼ BOTTOM', 8, y+(i===0?-5:14));
    });
    // Freccia verticale
    ctx.beginPath(); ctx.strokeStyle='#ffd166'; ctx.lineWidth=2;
    ctx.moveTo(canvas.width/2, y1); ctx.lineTo(canvas.width/2, y2); ctx.stroke();
    ctx.fillStyle='rgba(7,8,13,0.85)'; ctx.fillRect(8,8,280,38);
    ctx.fillStyle='#00e8b0'; ctx.font='bold 11px JetBrains Mono,monospace';
    ctx.fillText(`✅ ${refObjectCm}cm = scala ok!`, 18, 31);
    const dispEl = document.getElementById('calibScaleDisplay');
    if (dispEl) dispEl.textContent = `✓ ${refObjectCm}cm calibrati`;
    setStatus(`✅ Calibrato! Scala: ${cmPerNormUnit.toFixed(0)} cm/unità`, 'ok');
    showToast(`✅ Calibrazione OK! ${refObjectCm}cm rilevati`);
    if (navigator.vibrate) navigator.vibrate([100,50,100]);
  }
}

function resetRefCalib() {
  cmPerNormUnit = null; refPoint1 = null; refPoint2 = null; refCalibMode = false;
  canvas.style.cursor = ''; canvas.onclick = null; canvas.ontouchend = null;
  const d = document.getElementById('calibScaleDisplay');
  if (d) d.textContent = 'non calibrato';
  showToast('Calibrazione resettata');
}

// ─────────────────────────────────────────────────────────
// SETUP
// ─────────────────────────────────────────────────────────
function setSlowMoFactor() {
  const sel = document.getElementById('videoFpsSelect');
  slowMoFactor = sel ? parseFloat(sel.value) : 1.0;
  // Per video normali (30fps) aumenta le soglie perché
  // c'è più jitter nei landmark e meno frame per rilevare il salto
  if (slowMoFactor === 1.0) {
    AIR_THRESH = 0.022;  // più alto per 30fps
  } else {
    AIR_THRESH = AIR_THRESH_INIT;  // standard per slow-mo
  }
}

function setCorrectionFactor(val) {
  correctionFactor = parseFloat(val) || 1.0;
  const d = document.getElementById('corrFactorDisplay');
  if (d) d.textContent = 'fattore ×' + correctionFactor.toFixed(2);
}

async function startAnalysis() {
  if (analyzing) return;
  await loadMP();
  resetState();
  setSlowMoFactor();
  correctionFactor = parseFloat(document.getElementById('corrFactorInput')?.value || '1.0') || 1.0;
  resetCalibrationBar();
  analyzing = true;
  videoEl.currentTime = 0;
  document.getElementById('analyzeBtn').disabled = true;
  setStatus('⏳ Calibrazione — mantieni l\'atleta fermo nel frame...', 'run');
  document.getElementById('dot2').classList.add('live');
  videoEl.play();
  processFrame();
}

function processFrame() {
  if (!analyzing) return;
  if (videoEl.paused || videoEl.ended) { finishAnalysis(); return; }
  frameT = videoEl.currentTime;
  pose.send({ image: videoEl })
    .then(() => { rafId = requestAnimationFrame(processFrame); })
    .catch(() => { rafId = requestAnimationFrame(processFrame); });
}

// ─────────────────────────────────────────────────────────
// POSE RESULTS
// ─────────────────────────────────────────────────────────
function onPoseResults(results) {
  canvas.width  = videoEl.videoWidth  || 640;
  canvas.height = videoEl.videoHeight || 360;
  chartC.width  = chartC.offsetWidth;
  chartC.height = chartC.offsetHeight;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(results.image, 0, 0, canvas.width, canvas.height);
  frameCount++;

  if (!results.poseLandmarks) {
    lostFrames++;
    if (lostFrames > MAX_LOST && isInAir) _landingDetected();
    if (lostFrames > 60 && baselineY !== null) _resetBaseline();
    drawHUD(0.5, 0.5, 0, false, true);
    return;
  }

  const lm  = results.poseLandmarks;
  const lH  = lm[23], rH = lm[24];
  const vis = (lH.visibility + rH.visibility) / 2;

  if (vis < MIN_VIS) {
    lostFrames++;
    if (lostFrames > MAX_LOST && isInAir) _landingDetected();
    if (window.drawConnectors && window.POSE_CONNECTIONS)
      drawConnectors(ctx, lm, POSE_CONNECTIONS, { color:'rgba(100,100,120,0.25)', lineWidth:1 });
    drawHUD(0.5, 0.5, curJumpH, false, false, '⚠ ATLETA PARZIALMENTE VISIBILE');
    return;
  }

  lostFrames = 0;

  if (window.drawConnectors && window.POSE_CONNECTIONS) {
    drawConnectors(ctx, lm, POSE_CONNECTIONS, { color:'rgba(79,142,255,0.6)', lineWidth:2 });
    drawLandmarks(ctx, lm, { color:'#ff5f7e', fillColor:'rgba(255,95,126,0.3)', lineWidth:1, radius:3 });
    [lm[27], lm[28]].forEach(a => {
      ctx.beginPath();
      ctx.arc(a.x*canvas.width, a.y*canvas.height, 6, 0, Math.PI*2);
      ctx.fillStyle = isInAir ? 'rgba(255,209,102,0.9)' : 'rgba(0,232,176,0.9)';
      ctx.fill();
    });
  }

  const rawHipY = (lH.y + rH.y) / 2;
  const rawHipX = (lH.x + rH.x) / 2;
  hipYSmoothed  = hipYSmoothed === null ? rawHipY : EMA_ALPHA*rawHipY + (1-EMA_ALPHA)*hipYSmoothed;
  const hipY = hipYSmoothed, hipX = rawHipX;

  const lA = lm[27], rA = lm[28];
  const ankleY   = (lA.y + rA.y) / 2;
  const ankleVis = (lA.visibility + rA.visibility) / 2;

  // Piede più basso (y maggiore = più in basso nell'immagine)
  const lF = lm[31], rF = lm[32];
  const footVis = Math.min(lF.visibility, rF.visibility);
  const footY   = Math.max(lF.y, rF.y);
  if (footVis > 0.3) {
    footTrack.push({ t: frameT, y: footY });
    footTrack = footTrack.filter(p => frameT - p.t <= 3.0 * slowMoFactor);
  }

  hipXHistory.push({ x:hipX, t:videoEl.currentTime });
  hipXHistory = hipXHistory.filter(p => videoEl.currentTime - p.t <= 2.0);

  // ── CALIBRAZIONE ─────────────────────────────────────
  if (baselineYSamples.length < BL_FRAMES) {
    baselineYSamples.push(hipY);
    if (ankleVis > 0.4) baselineAnkleSamples.push(ankleY);
    if (footVis > 0.3) baselineFootSamples.push(footY);
    const pct = Math.round((baselineYSamples.length / BL_FRAMES) * 100);
    if (baselineYSamples.length === BL_FRAMES) {
      const s = [...baselineYSamples].sort((a,b)=>a-b);
      baselineY      = s[Math.floor(s.length * 0.55)];
      baselineBuffer = [...baselineYSamples];
      if (baselineAnkleSamples.length > 10) {
        const sa = [...baselineAnkleSamples].sort((a,b)=>a-b);
        baselineAnkleY = sa[Math.floor(sa.length * 0.70)];
      }
      if (baselineFootSamples.length > 10) {
        const sf = [...baselineFootSamples].sort((a,b)=>a-b);
        baselineFootY = sf[Math.floor(sf.length * 0.5)];
      }
      setStatus('✅ Calibrazione OK! Pronto per il salto.', 'ok');
      showCalibrationBanner();
    } else {
      setStatus(`⏳ Calibrazione ${pct}% — atleta fermo nel frame...`, 'run');
      updateCalibrationBar(pct);
    }
    drawHUD(hipX, hipY, 0, true, false);
    return;
  }

  // ── ADAPTIVE BASELINE ─────────────────────────────────
  if (frameCount % 8 === 0 && !isInAir) {
    if (baselineY - hipY < AIR_THRESH * 0.5) {
      baselineBuffer.push(hipY);
      if (baselineBuffer.length > 90) baselineBuffer.shift();
      const sorted = [...baselineBuffer].sort((a,b)=>a-b);
      baselineY = sorted[Math.floor(sorted.length * 0.55)];
      if (ankleVis > 0.4) {
        baselineAnkleSamples.push(ankleY);
        if (baselineAnkleSamples.length > 90) baselineAnkleSamples.shift();
        const sa = [...baselineAnkleSamples].sort((a,b)=>a-b);
        baselineAnkleY = sa[Math.floor(sa.length * 0.70)];
      }
      if (footVis > 0.3) {
        baselineFootSamples.push(footY);
        if (baselineFootSamples.length > 90) baselineFootSamples.shift();
        const sf = [...baselineFootSamples].sort((a,b)=>a-b);
        baselineFootY = sf[Math.floor(sf.length * 0.5)];
      }
    }
  }

  const elevNorm = baselineY - hipY;

  // ── SCALA ────────────────────────────────────────────
  let scale;
  if (cmPerNormUnit !== null) {
    scale = cmPerNormUnit;
  } else {
    const athId = document.getElementById('sessionAthlete').value;
    const ath   = athId ? getAthleteById(athId) : null;
    const athH  = (ath && ath.height) ? parseInt(ath.height) : 180;
    scale = athH / 0.52;
  }

  curJumpH = Math.max(0, Math.round(elevNorm * scale * correctionFactor));

  // ── RILEVAMENTO RINCORSA ──────────────────────────────
  // Calcola velocità laterale anche per distinguere rincorsa da fermo
  // Durante rincorsa le anche si muovono orizzontalmente prima del decollo
  const recentX = hipXHistory.filter(p => videoEl.currentTime - p.t <= 0.3);
  const isApproaching = recentX.length >= 2
    ? Math.abs(recentX[recentX.length-1].x - recentX[0].x) > 0.04
    : false;

  // Soglia più bassa durante rincorsa (corpo inclinato → anche più alte)
  const dynThresh = isApproaching ? AIR_THRESH * 0.80 : AIR_THRESH;

  // Ground check con caviglie + velocità verticale
  // Durante atterraggio con rincorsa le caviglie tornano al suolo
  // anche se le anche sono ancora un po' alte per inerzia
  const ankleOnGround = baselineAnkleY !== null && ankleVis > 0.25
    && ankleY >= baselineAnkleY - 0.022;

  // ── JUMP DETECTION ────────────────────────────────────
  if (elevNorm > dynThresh && !ankleOnGround) {
    if (!isInAir) {
      jumpAirFrames++;
      if (jumpAirFrames >= MIN_AIR_FRAMES) {
        isInAir         = true;
        jumpPeakNorm    = 0;
        flightStartTime = videoEl.currentTime;
        AIR_THRESH      = AIR_THRESH_GAME;
        // Approch speed
        const now = videoEl.currentTime;
        const w05 = hipXHistory.filter(p => now-p.t<=0.6 && now-p.t>0.05);
        if (w05.length >= 2) {
          const dx = Math.abs(w05[w05.length-1].x - w05[0].x) * 4.0;
          const dt = (w05[w05.length-1].t - w05[0].t) * slowMoFactor;
          if (dt > 0) lastApproachSpd = Math.round(dx/dt*10)/10;
        }
      }
    }
    if (isInAir) jumpPeakNorm = Math.max(jumpPeakNorm, elevNorm);
  } else {
    // Decay graduale — non resettare subito durante rincorsa
    if (isApproaching && isInAir) {
      jumpAirFrames = Math.max(0, jumpAirFrames - 1);
      if (jumpAirFrames === 0) _landingDetected();
    } else {
      jumpAirFrames = 0;
      if (isInAir) _landingDetected();
    }
  }

  if (frameCount % 4 === 0) {
    jumpHistory.push(Math.max(0, curJumpH));
    if (jumpHistory.length > 200) jumpHistory.shift();
    drawChart();
  }

  updateStats();
  drawHUD(hipX, hipY, curJumpH, false, false);

  const hasAth = document.getElementById('sessionAthlete').value;
  document.getElementById('saveBtn').disabled = !(hasAth && jumpListData.length);
  const wb = document.getElementById('waBtn');
  if (wb) wb.disabled = !jumpListData.length;
}

// ─────────────────────────────────────────────────────────
// LANDING
// ─────────────────────────────────────────────────────────
function _landingDetected() {
  if (!isInAir || jumpPeakNorm <= 0) { isInAir=false; jumpAirFrames=0; return; }

  let scale;
  if (cmPerNormUnit !== null) {
    scale = cmPerNormUnit;
  } else {
    const athId = document.getElementById('sessionAthlete').value;
    const ath   = athId ? getAthleteById(athId) : null;
    const athH  = (ath && ath.height) ? parseInt(ath.height) : 180;
    scale = athH / 0.52;
  }

  const hipCm = Math.round(jumpPeakNorm * scale * correctionFactor);

  // Tempo di volo dai piedi; se non misurabile, stima grezza dalle anche
  const flightSecFeet = measureFlightFromFeet();
  let flightSec = flightSecFeet;
  if (flightSec === null && flightStartTime !== null) {
    flightSec = (videoEl.currentTime - flightStartTime) / slowMoFactor;
  }
  flightStartTime = null;
  if (flightSec !== null) {
    lastFlightMs = Math.round(flightSec * 1000);
  }

  const flightCm = flightSecFeet !== null ? flightHeightCm(flightSecFeet) : null;
  const useFlight = heightMethod === 'flight' && flightCm !== null;
  const heightCm  = useFlight ? flightCm : hipCm;

  if (heightCm < 5 || heightCm > 120) { isInAir=false; jumpAirFrames=0; jumpPeakNorm=0; return; }

  if (lastFlightMs > maxFlightMs) maxFlightMs = lastFlightMs;
  lastJumpMethod = useFlight ? 'flight' : 'hip';
  sessionMethods.add(lastJumpMethod);

  jumpCount++;
  jumpListData.push(heightCm);
  if (heightCm > maxJumpH) maxJumpH = heightCm;
  curJumpH = heightCm;
  addJumpItem(heightCm, heightCm===maxJumpH, lastFlightMs, lastApproachSpd, lastJumpMethod);
  isInAir=false; jumpAirFrames=0; jumpPeakNorm=0;
}

// Altezza del baricentro dal tempo di volo: h = g·t²/8 (in cm)
function flightHeightCm(flightSec) {
  return Math.round(G_ACC * flightSec * flightSec / 8 * 100);
}

// Trova decollo e atterraggio sulla traccia del piede più basso.
// Restituisce i secondi reali di volo oppure null se i piedi non sono
// stati visti bene (in quel caso si usa il metodo delle anche).
function measureFlightFromFeet() {
  if (baselineFootY === null || baselineY === null || footTrack.length < 4) return null;
  const legLen = baselineFootY - baselineY;            // anca→punta, in unità immagine
  if (legLen <= 0.02) return null;
  const groundY = baselineFootY - Math.max(0.006, legLen * 0.05);

  // Picco: punto più alto del piede nella finestra del salto
  const from = (flightStartTime !== null ? flightStartTime : frameT) - 0.6 * slowMoFactor;
  const win  = footTrack.filter(p => p.t >= from);
  if (win.length < 4) return null;
  let peak = 0;
  win.forEach((p, i) => { if (p.y < win[peak].y) peak = i; });
  if (win[peak].y >= groundY) return null;             // i piedi non si sono staccati

  // Decollo: ultimo campione a terra prima del picco (interpolato)
  let i = peak;
  while (i > 0 && win[i].y < groundY) i--;
  if (win[i].y < groundY) return null;                 // decollo fuori dalla finestra
  // La soglia groundY sta qualche cm sopra il pavimento (serve contro il rumore):
  // si prolunga la traiettoria dei primi campioni in aria fino al suolo vero,
  // altrimenti il volo risulta più corto di ~30 ms.
  const a1 = win[i+1], a2 = (i+2 <= peak) ? win[i+2] : win[i+1];
  const tOff = clamp(a1 === a2 ? crossTime(win[i], a1, groundY) : crossTime(a1, a2, baselineFootY),
                     win[i].t, a1.t);

  // Atterraggio: primo campione a terra dopo il picco (interpolato)
  let j = peak;
  while (j < win.length - 1 && win[j].y < groundY) j++;
  if (win[j].y < groundY) return null;                 // non ancora atterrato
  const b1 = win[j-1], b2 = (j-2 >= peak) ? win[j-2] : win[j-1];
  const tOn = clamp(b1 === b2 ? crossTime(b1, win[j], groundY) : crossTime(b2, b1, baselineFootY),
                    b1.t, win[j].t);

  const sec = (tOn - tOff) / slowMoFactor;
  return (sec >= 0.15 && sec <= 1.2) ? sec : null;
}

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function crossTime(a, b, y) {
  if (b.y === a.y) return b.t;
  return a.t + (b.t - a.t) * (y - a.y) / (b.y - a.y);
}

function setHeightMethod(m) {
  heightMethod = m === 'hip' ? 'hip' : 'flight';
  localStorage.setItem('vbjump_method', heightMethod);
  renderMethodButtons();
}

function renderMethodButtons() {
  ['flight','hip'].forEach(m => {
    const b = document.getElementById('method-' + m);
    if (!b) return;
    const on = m === heightMethod;
    b.style.background  = on ? 'rgba(79,142,255,0.15)' : 'transparent';
    b.style.color       = on ? 'var(--blue)' : 'var(--muted)';
    b.style.borderColor = on ? 'var(--blue)' : 'var(--brd)';
  });
}
document.addEventListener('DOMContentLoaded', renderMethodButtons);

function _resetBaseline() {
  baselineY=null; baselineYSamples=[]; baselineBuffer=[];
  baselineAnkleY=null; baselineAnkleSamples=[];
  baselineFootY=null; baselineFootSamples=[]; footTrack=[];
  baselineHeadY=null; headYSamples=[]; athleteHeightNorm=null;
  hipYSmoothed=null; headYSmoothed=null;
  setStatus('⚠ Atleta uscito — ricalibrazione...', 'run');
}

// ─────────────────────────────────────────────────────────
// DRAWING
// ─────────────────────────────────────────────────────────
function drawHUD(hipX, hipY, elev, calib, noSkeleton, warning) {
  const cx = hipX*canvas.width, cy = hipY*canvas.height;
  if (baselineY !== null && !noSkeleton) {
    const by = baselineY*canvas.height;
    ctx.beginPath(); ctx.setLineDash([5,4]);
    ctx.strokeStyle='rgba(79,142,255,0.4)'; ctx.lineWidth=1.5;
    ctx.moveTo(0,by); ctx.lineTo(canvas.width,by); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle='rgba(79,142,255,0.6)'; ctx.font='8px JetBrains Mono,monospace';
    ctx.fillText('BASELINE', 4, by-4);
    if (cy < by && isInAir) {
      ctx.beginPath(); ctx.strokeStyle='#00e8b0'; ctx.lineWidth=3;
      ctx.moveTo(cx,by); ctx.lineTo(cx,cy); ctx.stroke();
      ctx.beginPath(); ctx.fillStyle='#00e8b0';
      ctx.moveTo(cx,cy-9); ctx.lineTo(cx-6,cy+4); ctx.lineTo(cx+6,cy+4); ctx.fill();
      ctx.fillStyle='#00e8b0'; ctx.font='bold 12px JetBrains Mono,monospace';
      ctx.fillText(elev+'cm', cx+10, cy+4);
    }
  }
  const boxH = warning ? 62 : 52;
  ctx.fillStyle='rgba(7,8,13,0.85)'; ctx.fillRect(8,8,240,boxH);
  ctx.strokeStyle = calib?'#ffd166':noSkeleton?'#ff5f7e':'#4f8eff';
  ctx.lineWidth=1; ctx.strokeRect(8,8,240,boxH);
  ctx.font='bold 10px JetBrains Mono,monospace';
  if (calib) {
    ctx.fillStyle='#ffd166'; ctx.fillText('CALIBRAZIONE...', 18, 28);
  } else if (noSkeleton) {
    ctx.fillStyle='#ff5f7e'; ctx.fillText('⚠ ATLETA NON RILEVATO', 18, 28);
  } else {
    ctx.fillStyle = isInAir?'#00e8b0':'#4f8eff';
    ctx.fillText(isInAir?'▲ IN ARIA — '+elev+' cm':'● A TERRA', 18, 28);
  }
  const calOk = cmPerNormUnit ? `✓ ref ${Math.round(cmPerNormUnit)}` : 'no ref';
  ctx.fillStyle='#4a5080'; ctx.font='9px JetBrains Mono,monospace';
  ctx.fillText(`SALTI:${jumpCount}  MAX:${maxJumpH}cm  ${calOk}`, 18, 44);
  if (warning) {
    ctx.fillStyle='#ffd166'; ctx.font='8px JetBrains Mono,monospace';
    ctx.fillText(warning, 18, 58);
  }
}

function drawChart() {
  const w=chartC.width, h=chartC.height;
  chartCtx.clearRect(0,0,w,h);
  if (jumpHistory.length < 2) return;
  const max=Math.max(...jumpHistory,10), step=w/(jumpHistory.length-1);
  const grad=chartCtx.createLinearGradient(0,0,0,h);
  grad.addColorStop(0,'rgba(79,142,255,0.3)'); grad.addColorStop(1,'rgba(79,142,255,0)');
  chartCtx.beginPath(); chartCtx.moveTo(0,h);
  jumpHistory.forEach((v,i)=>chartCtx.lineTo(i*step,h-(v/max)*(h-6)));
  chartCtx.lineTo(w,h); chartCtx.closePath(); chartCtx.fillStyle=grad; chartCtx.fill();
  chartCtx.beginPath(); chartCtx.strokeStyle='#4f8eff'; chartCtx.lineWidth=1.5;
  jumpHistory.forEach((v,i)=>{ const x=i*step,y=h-(v/max)*(h-6); i===0?chartCtx.moveTo(x,y):chartCtx.lineTo(x,y); });
  chartCtx.stroke();
}

// ─────────────────────────────────────────────────────────
// STATS
// ─────────────────────────────────────────────────────────
function updateStats() {
  const avg = jumpListData.length ? Math.round(jumpListData.reduce((a,b)=>a+b,0)/jumpListData.length) : null;
  document.getElementById('maxJump').innerHTML    = (maxJumpH||'--')+'<span class="st-unit">cm</span>';
  document.getElementById('curJump').innerHTML    = (curJumpH||'--')+'<span class="st-unit">cm</span>';
  document.getElementById('jumpCount').textContent = jumpCount;
  document.getElementById('avgJump').innerHTML    = (avg||'--')+'<span class="st-unit">cm</span>';
  document.getElementById('flightTime').innerHTML = (lastFlightMs||'--')+'<span class="st-unit">ms</span>';
  document.getElementById('approachSpeed').innerHTML = (lastApproachSpd||'--')+'<span class="st-unit">m/s</span>';
  const r = maxJumpH>=60?'🏆 Eccellente':maxJumpH>=45?'✅ Buono':maxJumpH>=30?'📈 Nella media':'🔄 In analisi';
  document.getElementById('maxBadge').textContent  = maxJumpH ? r : 'In attesa';
  document.getElementById('curBadge').textContent  = isInAir ? '🔴 IN ARIA' : '⚫ A TERRA';
  if (lastFlightMs) document.getElementById('flightSub').textContent = `max: ${maxFlightMs}ms`;
  if (lastApproachSpd) document.getElementById('approachSub').textContent = lastApproachSpd>3?'🔥 Esplosiva':'💨 Moderata';
  if (jumpListData.length>=4) {
    const half=Math.floor(jumpListData.length/2);
    const a1=jumpListData.slice(0,half).reduce((a,b)=>a+b,0)/half;
    const a2=jumpListData.slice(half).reduce((a,b)=>a+b,0)/(jumpListData.length-half);
    const drop=Math.round(a1-a2);
    const fb=document.getElementById('fatigueBadge');
    if(fb) fb.textContent=drop>=3?`⚠ calo ${drop}cm`:drop<=-2?`✓ +${Math.abs(drop)}cm`:'sessione';
  }
}

function addJumpItem(h, best, flightMs, approachSpd, method) {
  const list=document.getElementById('jumpList');
  const ph=list.querySelector('div:not(.jitem)'); if(ph) ph.remove();
  const el=document.createElement('div');
  el.className='jitem'+(best?' best':'');
  el.innerHTML=`
    <div>
      <span class="j-num">SALTO #${jumpCount}</span>
      <div style="font-family:'JetBrains Mono',monospace;font-size:0.55rem;color:var(--muted);margin-top:2px;">
        ${method==='flight'?'⏱ volo':'📏 anca'}${flightMs?' · '+flightMs+'ms':''}${approachSpd?' · 💨 '+approachSpd+'m/s':''}
      </div>
    </div>
    <div style="display:flex;align-items:center;gap:6px;">
      <span class="j-val">${h}<span style="font-size:.8rem;color:var(--muted)"> cm</span></span>
      ${best?'<span class="j-badge">BEST</span>':''}
    </div>`;
  list.prepend(el);
}

// ─────────────────────────────────────────────────────────
// SESSION / WHATSAPP
// ─────────────────────────────────────────────────────────
function saveSession() {
  const athId=document.getElementById('sessionAthlete').value;
  if(!athId||!jumpListData.length) return;
  const avg=Math.round(jumpListData.reduce((a,b)=>a+b,0)/jumpListData.length);
  addSession({
    athleteId:athId, date:new Date().toLocaleDateString('it-IT'),
    dateSort:Date.now(), maxHeight:maxJumpH, avgHeight:avg,
    jumpCount, maxFlightMs, lastApproachSpd,
    method: sessionMethods.size === 1 ? [...sessionMethods][0] : 'misto',
    note:document.getElementById('sessionNote').value||'',
    jumps:[...jumpListData],
  });
  document.getElementById('saveBtn').disabled=true;
  showToast('✓ Sessione salvata! Max: '+maxJumpH+' cm');
}

function shareWhatsApp() {
  const athId=document.getElementById('sessionAthlete').value;
  const ath=athId?getAthleteById(athId):null;
  const name=ath?ath.name:'Atleta';
  const avg=jumpListData.length?Math.round(jumpListData.reduce((a,b)=>a+b,0)/jumpListData.length):0;
  const fpsLabels={'1':'30fps','2':'60fps','4':'120fps','8':'240fps'};
  const fpsSel=document.getElementById('videoFpsSelect');
  const fpsLabel=fpsLabels[fpsSel?fpsSel.value:'1']||'';
  const rating=maxJumpH>=60?'🏆 Eccellente':maxJumpH>=45?'✅ Buono':maxJumpH>=30?'📈 Nella media':'🔰 In sviluppo';
  const club=JSON.parse(localStorage.getItem('vbjump_club')||'{}');
  const clubLine=club.name?`${club.emoji||'🏐'} ${club.name}\n`:'';
  const msg=`${clubLine}📊 *REPORT SALTO — ${name}*\n\n`
    +`🔝 Elevazione max: *${maxJumpH} cm*\n`
    +`📈 Media sessione: *${avg} cm*\n`
    +`🔢 Salti analizzati: *${jumpCount}*\n`
    +`⏱ Volo max: *${maxFlightMs||'--'} ms*\n`
    +`${rating}\n\n`
    +`📹 Video: ${fpsLabel}\n`
    +`📅 ${new Date().toLocaleDateString('it-IT')}\n\n`
    +`_Analisi effettuata con VBJump Pro_`;
  window.open('https://wa.me/?text='+encodeURIComponent(msg),'_blank');
}

// ─────────────────────────────────────────────────────────
// RESET
// ─────────────────────────────────────────────────────────
function resetState() {
  baselineY=null; baselineYSamples=[]; baselineBuffer=[];
  baselineAnkleY=null; baselineAnkleSamples=[];
  baselineHeadY=null; headYSamples=[]; athleteHeightNorm=null;
  hipYSmoothed=null; headYSmoothed=null; hipXHistory=[];
  maxJumpH=0; curJumpH=0; jumpPeakNorm=0; jumpCount=0;
  isInAir=false; jumpAirFrames=0; lostFrames=0;
  flightStartTime=null; lastFlightMs=0; maxFlightMs=0; lastApproachSpd=0;
  AIR_THRESH=AIR_THRESH_INIT;
  // La calibrazione con l'oggetto NON si azzera qui: prima veniva persa
  // premendo AVVIA. Si azzera solo con il pulsante RESET della calibrazione.
  refCalibMode=false;
  baselineFootY=null; baselineFootSamples=[]; footTrack=[];
  lastJumpMethod=null; sessionMethods=new Set(); frameT=0;
  canvas.style.cursor=''; canvas.onclick=null; canvas.ontouchend=null;
  jumpHistory=[]; jumpListData=[]; frameCount=0;
  const jl=document.getElementById('jumpList');
  if(jl) jl.innerHTML='<div style="text-align:center;padding:16px;font-family:\'JetBrains Mono\',monospace;font-size:0.65rem;color:var(--muted);">Nessun salto ancora</div>';
  if(canvas) ctx.clearRect(0,0,canvas.width,canvas.height);
  updateStats();
  const sb=document.getElementById('saveBtn'); if(sb) sb.disabled=true;
  const wb=document.getElementById('waBtn');   if(wb) wb.disabled=true;
}

function resetAnalysis() {
  analyzing=false; cancelAnimationFrame(rafId);
  videoEl.pause();
  if(videoEl.src && videoEl.src.startsWith('blob:')) URL.revokeObjectURL(videoEl.src);
  videoEl.src='';
  const fi=document.getElementById('fileInput'); if(fi) fi.value='';
  resetState();
  document.getElementById('uploadWrap').style.display='block';
  document.getElementById('videoWrap').style.display='none';
  document.getElementById('analyzeBtn').disabled=false;
  document.getElementById('dot2').classList.remove('live');
  resetCalibrationBar();
  const slider=document.getElementById('corrFactorInput');
  if(slider){slider.value='1.0'; setCorrectionFactor('1.0');}
  setStatus('Pronto. Seleziona framerate e premi AVVIA.','');
}

function finishAnalysis() {
  analyzing=false; cancelAnimationFrame(rafId);
  document.getElementById('analyzeBtn').disabled=false;
  document.getElementById('dot2').classList.remove('live');
  const hasAth=document.getElementById('sessionAthlete').value;
  if(hasAth&&jumpListData.length) document.getElementById('saveBtn').disabled=false;
  const wb=document.getElementById('waBtn'); if(wb&&jumpListData.length) wb.disabled=false;
  setStatus(`✓ Analisi completata — ${jumpCount} salti, max ${maxJumpH}cm`,'ok');
}

function setStatus(msg,cls) {
  const b=document.getElementById('statusBar');
  if(b){b.textContent=msg; b.className='status '+(cls||'');}
}

// ─────────────────────────────────────────────────────────
// MEDIAPIPE
// ─────────────────────────────────────────────────────────
function loadMP() {
  return new Promise((resolve,reject)=>{
    if(poseLoaded){resolve();return;}
    document.getElementById('loadingOv').classList.add('show');
    const scripts=[
      'https://cdn.jsdelivr.net/npm/@mediapipe/camera_utils/camera_utils.js',
      'https://cdn.jsdelivr.net/npm/@mediapipe/drawing_utils/drawing_utils.js',
      'https://cdn.jsdelivr.net/npm/@mediapipe/pose/pose.js',
    ];
    let i=0;
    function next(){
      if(i>=scripts.length){
        initPose().then(()=>{
          document.getElementById('loadingOv').classList.remove('show');
          poseLoaded=true; resolve();
        }).catch(reject); return;
      }
      const s=document.createElement('script');
      s.src=scripts[i++]; s.onload=next;
      s.onerror=()=>reject(new Error('MediaPipe non caricato'));
      document.head.appendChild(s);
    }
    next();
  });
}

async function initPose(){
  pose=new Pose({locateFile:f=>`https://cdn.jsdelivr.net/npm/@mediapipe/pose/${f}`});
  pose.setOptions({modelComplexity:1,smoothLandmarks:true,enableSegmentation:false,
    minDetectionConfidence:0.5,minTrackingConfidence:0.5});
  pose.onResults(onPoseResults);
  await pose.initialize();
}
