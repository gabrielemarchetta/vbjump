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
const correctionFactor = 1.0;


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
let frameT           = 0;      // tempo video del frame inviato a MediaPipe
let footTrack        = [];     // [{t, y}] posizione verticale del piede più basso
let baselineFootY    = null;
let baselineFootSamples = [];
let lastJumpMethod   = null;

// ── Controllo qualità del video ──────────────────────────
// Raccoglie segnali durante l'analisi; a fine video spiega perché la misura
// non è affidabile invece di mostrare 0 cm.
const ANALYSIS_RATE = 0.35;   // il video gira più lento così MediaPipe non salta frame
let Q = null;
function newQuality() {
  return { frames:0, noPose:0, lowVis:0, edge:0, switches:0, bodyH:[],
           lastX:null, lastT:null, firstT:null, endT:null, hipJumps:0 };
}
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

async function startAnalysis() {
  if (analyzing) return;
  await loadMP();
  resetState();
  setSlowMoFactor();
  resetCalibrationBar();
  analyzing = true;
  Q = newQuality();
  hideQuality();
  videoEl.currentTime = 0;
  videoEl.playbackRate = ANALYSIS_RATE;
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
  if (Q) {
    Q.frames++;
    if (Q.firstT === null) Q.firstT = frameT;
    Q.endT = frameT;
  }

  if (!results.poseLandmarks) {
    if (Q) Q.noPose++;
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
    if (Q) Q.lowVis++;
    lostFrames++;
    if (lostFrames > MAX_LOST && isInAir) _landingDetected();
    if (window.drawConnectors && window.POSE_CONNECTIONS)
      drawConnectors(ctx, lm, POSE_CONNECTIONS, { color:'rgba(100,100,120,0.25)', lineWidth:1 });
    drawHUD(0.5, 0.5, curJumpH, false, false, '⚠ ATLETA PARZIALMENTE VISIBILE');
    return;
  }

  lostFrames = 0;
  if (Q) {
    const hx = (lH.x + rH.x) / 2;
    if (hx < 0.08 || hx > 0.92) Q.edge++;
    // Salto improvviso di posizione = MediaPipe è passato a un'altra persona
    if (Q.lastX !== null && Math.abs(hx - Q.lastX) > 0.25 && (frameT - Q.lastT) < 0.4 * slowMoFactor) Q.switches++;
    Q.lastX = hx; Q.lastT = frameT;
    const fy = Math.max(lm[31].y, lm[32].y);
    if (lm[0].visibility > 0.5) Q.bodyH.push(fy - lm[0].y);
  }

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
  {
    // Stima grezza (solo ripiego quando i piedi non si vedono): altezza atleta / 0.52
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
  {
    // Stima grezza (solo ripiego quando i piedi non si vedono): altezza atleta / 0.52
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
  const useFlight = flightCm !== null;
  const heightCm  = useFlight ? flightCm : hipCm;

  if (heightCm < 5 || heightCm > 120) { isInAir=false; jumpAirFrames=0; jumpPeakNorm=0; return; }

  if (lastFlightMs > maxFlightMs) maxFlightMs = lastFlightMs;
  lastJumpMethod = useFlight ? 'flight' : 'hip';
  if (Q && !useFlight) Q.hipJumps++;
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
  ctx.fillStyle='#4a5080'; ctx.font='9px JetBrains Mono,monospace';
  ctx.fillText(`SALTI:${jumpCount}  MAX:${maxJumpH}cm`, 18, 44);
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
  document.getElementById('jumpCount').textContent = jumpCount;
  document.getElementById('avgJump').innerHTML    = (avg||'--')+'<span class="st-unit">cm</span>';
  document.getElementById('flightTime').innerHTML = (lastFlightMs||'--')+'<span class="st-unit">ms</span>';
  const r = maxJumpH>=60?'🏆 Eccellente':maxJumpH>=45?'✅ Buono':maxJumpH>=30?'📈 Nella media':'🔄 In analisi';
  document.getElementById('maxBadge').textContent  = maxJumpH ? r : 'In attesa';
  if (lastFlightMs) document.getElementById('flightSub').textContent = `max: ${maxFlightMs}ms`;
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
        ${method==='flight'?'⏱ volo':'📏 anca'}${flightMs?' · '+flightMs+'ms':''}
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
  baselineFootY=null; baselineFootSamples=[]; footTrack=[];
  lastJumpMethod=null; sessionMethods=new Set(); frameT=0;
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
  videoEl.playbackRate=1;
  Q=null; hideQuality();
  if(videoEl.src && videoEl.src.startsWith('blob:')) URL.revokeObjectURL(videoEl.src);
  videoEl.src='';
  const fi=document.getElementById('fileInput'); if(fi) fi.value='';
  resetState();
  document.getElementById('uploadWrap').style.display='block';
  document.getElementById('videoWrap').style.display='none';
  document.getElementById('analyzeBtn').disabled=false;
  document.getElementById('dot2').classList.remove('live');
  resetCalibrationBar();
  setStatus('Pronto. Seleziona framerate e premi AVVIA.','');
}

function finishAnalysis() {
  analyzing=false; cancelAnimationFrame(rafId);
  videoEl.playbackRate = 1;
  document.getElementById('analyzeBtn').disabled=false;
  document.getElementById('dot2').classList.remove('live');

  const q = evaluateQuality();
  const usable = jumpListData.length > 0 && !q.blocking;
  const hasAth=document.getElementById('sessionAthlete').value;
  document.getElementById('saveBtn').disabled = !(hasAth && usable);
  const wb=document.getElementById('waBtn'); if(wb) wb.disabled = !usable;

  if (!jumpListData.length) {
    setStatus('❌ Nessun salto misurato — leggi sotto il perché', 'err');
  } else if (q.blocking) {
    setStatus(`❌ Video non affidabile: ${jumpCount} salti trovati ma le misure non sono valide`, 'err');
    document.getElementById('jumpList').style.opacity = '0.35';
  } else if (q.issues.length) {
    setStatus(`⚠ ${jumpCount} salti, max ${maxJumpH}cm — controlla gli avvisi sotto`, 'warn');
  } else {
    setStatus(`✓ Analisi completata — ${jumpCount} salti, max ${maxJumpH}cm`,'ok');
  }
  showQuality(q, jumpListData.length);
}

// Traduce i segnali raccolti in motivi comprensibili + cosa fare.
// blocking = la misura non va usata.
function evaluateQuality() {
  const issues = [];
  if (!Q || !Q.frames) return { blocking:true, issues:[{ blocking:true,
    msg:'Il video non è stato analizzato.', fix:'Ricarica il video e premi AVVIA ANALISI.' }] };
  const pct = n => Math.round(100 * n / Q.frames);
  const lost = Q.noPose + Q.lowVis;
  const sorted = [...Q.bodyH].sort((a,b)=>a-b);
  const bodyH = sorted.length ? sorted[Math.floor(sorted.length/2)] : 0;
  const realSec = Q.endT !== null ? (Q.endT - Q.firstT) / slowMoFactor : 0;
  const effFps = realSec > 0 ? Q.frames / realSec : 0;

  if (Q.switches >= 2) issues.push({ blocking:true,
    msg:'Nel video ci sono altre persone e l\'app è passata dall\'una all\'altra.',
    fix:'Riprendi un atleta alla volta, senza compagni che entrano nell\'inquadratura.' });
  if (lost / Q.frames > 0.25) issues.push({ blocking:true,
    msg:`L'atleta non è stato riconosciuto nel ${pct(lost)}% del video.`,
    fix:'Tutto il corpo, piedi compresi, deve restare sempre dentro l\'inquadratura. Telefono fermo, non seguire l\'atleta.' });
  if (bodyH > 0 && bodyH < 0.25) issues.push({ blocking:true,
    msg:`L'atleta è troppo piccolo: occupa solo il ${Math.round(bodyH*100)}% dell'altezza dell'immagine.`,
    fix:'Mettiti a 3–4 m: l\'atleta deve occupare circa metà dello schermo, con spazio sopra la testa per il salto.' });
  if (Q.edge / Q.frames > 0.2) issues.push({ blocking:false,
    msg:'L\'atleta è spesso sul bordo dell\'inquadratura.',
    fix:'Mettilo al centro dell\'immagine.' });
  if (effFps > 0 && effFps < 20) issues.push({ blocking:false,
    msg:`Sono stati analizzati solo ${Math.round(effFps)} fotogrammi per secondo di salto reale: il tempo di volo è impreciso.`,
    fix:'Gira in slow-motion (120 fps) e seleziona il framerate corretto in TIPO DI VIDEO.' });
  if (Q.hipJumps > 0) issues.push({ blocking:false,
    msg:`${Q.hipJumps} salti misurati senza vedere bene i piedi (📏 anca): sono stime grezze.`,
    fix:'Scarpe e pavimento ben visibili, luce davanti all\'atleta.' });
  if (!jumpListData.length && !issues.some(i => i.blocking)) issues.push({ blocking:true,
    msg: baselineY === null
      ? 'L\'app non ha trovato i 2–3 secondi iniziali con l\'atleta fermo.'
      : 'Nessun salto riconosciuto: i piedi non risultano staccati da terra.',
    fix:'Inizia con l\'atleta fermo 2–3 s, poi salto sul posto. Telefono fermo su un appoggio, a velocità normale va bene ma lo slow-motion è meglio.' });

  return { blocking: issues.some(i => i.blocking), issues };
}

function showQuality(q, nJumps) {
  const box = document.getElementById('qualityBox');
  if (!box) return;
  if (!q.issues.length) { box.style.display = 'none'; return; }
  box.style.display = 'block';
  box.className = 'quality ' + (q.blocking ? 'err' : 'warn');
  box.innerHTML = `<div class="q-title">${q.blocking
      ? (nJumps ? '❌ MISURE NON VALIDE' : '❌ SALTO NON MISURABILE')
      : '⚠ AVVISI'}</div>` +
    q.issues.map(i => `<div class="q-item"><div>${i.blocking ? '•' : '◦'} ${i.msg}</div>
      <div class="q-fix">→ ${i.fix}</div></div>`).join('');
}

function hideQuality() {
  const box = document.getElementById('qualityBox');
  if (box) box.style.display = 'none';
  const jl = document.getElementById('jumpList');
  if (jl) jl.style.opacity = '';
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
