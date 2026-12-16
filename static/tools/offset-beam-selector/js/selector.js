// js/selector.js
// Resolve the GTC-style rigging used by the moment-calc path. GTC beams carry it verbatim; Maxirig
// beams have no such block, so derive one: 8 m soft cap, GTC front/chain-block bands, rear-angle
// window from beam.rigging.max_rear_deg (else 30-60 deg, flagged as assumed). Shared by app.js and
// findSuitableBeams so there is one source of truth.
// With lugId, an ASSUMED 60 deg limit rises to the maker's own printed sling angle at that lug where that
// is steeper (Arthur 2026-12-16) - 60 was failing rigs shallower than the maker's. A stated limit never
// moves. Without lugId the limit stays 60: solveHeadMm opens rigs (and the finder offers them) below that.
function resolveRig(beam, lugId) {
  if (!beam) return null;
  if (beam.maker !== 'Maxirig') return beam.rigging;
  const mr = beam.rigging && beam.rigging.max_rear_deg;
  const maker = mr == null && lugId != null ? fixedSlingGeometry(beam, lugId) : { valid: false };
  const assumedMax = maker.valid ? Math.max(60, maker.rearDeg) : 60;
  return {
    head_height_mm: 3000, max_sling_len_mm: 8000,
    chain_block_mm: { min: 500, max: 6000 },
    front_sling_deg: { min: 80, max: 90 },   // up to 10 deg lean toward the rear (Arthur 2026-12-16)
    rear_sling_deg: { min: 30, max: mr != null ? mr : assumedMax },
    rearAssumed: mr == null
  };
}

// The tallest head height (top-sling rise) whose DELIVERED rear angle sits inside the rear-angle
// window. This is not the same as aiming the head at the window ceiling: levelling the beam
// re-lengthens the rear leg, so a head aimed at exactly 60 deg delivers ~60.1-60.9 deg and the app's
// own limit then rejects the rig it just recommended. Shared by app.js and findSuitableBeams so the
// two can never disagree about what rig a beam gets (same reason resolveRig is shared).
function solveHeadMm(beam, lugId, holeIndex, loadKg, wingKg) {
  const rig = resolveRig(beam), lug = lugById(beam, lugId);
  const run = beam.back_lug_x_mm - lug.x_mm;
  const rr = rig.rear_sling_deg, capLen = rig.max_sling_len_mm || 8000, cb = rig.chain_block_mm;
  const hMin = run * Math.tan(rr.min * Math.PI / 180), hMax = run * Math.tan(rr.max * Math.PI / 180);
  const aim = Math.max(hMin, Math.min(capLen, hMax));
  const at = head => {
    const su0 = suspensionGeometry(beam, lugId, holeIndex, loadKg, head, head, wingKg || 0);
    const fixedTail = Math.max(0, su0.LrLevel - 6000);   // LrLevel = rear leg that levels the beam
    const chainBlock = Math.max(cb.min, Math.min(cb.max, su0.LrLevel - fixedTail));
    return suspensionGeometry(beam, lugId, holeIndex, loadKg, head, fixedTail + chainBlock, wingKg || 0);
  };
  let su = at(aim);
  if (!(run > 0) || !su.valid || su.rearAngleDeg < rr.max) return { headMm: aim, su };
  let lo = hMin, hi = aim, best = aim, bestSu = su;      // bisect down to the tallest feasible head
  for (let i = 0; i < 30 && hi - lo > 1; i++) {
    const mid = (lo + hi) / 2, t = at(mid);
    if (t.valid && t.rearAngleDeg < rr.max) { best = mid; bestSu = t; lo = mid; } else hi = mid;
  }
  return { headMm: best, su: bestSu };
}

// Beam tilt the tool accepts (Arthur 2026-12-16): load end high (tiltDeg < 0) by any amount, as on landing; never
// low - the Maxirig op guides say "shall not be used with any forward tilt". 0.5 = the sling angles' tolerance.
function tiltOk(tiltDeg) { return tiltDeg <= 0.5; }

function lugById(beam, lugId) {
  return beam.offset_lugs.find(l => l.id === Number(lugId));
}

// Display label for an offset lug: the source chart's own lug tag when the chart letters its lugs
// (OLB-1 = A/B, OLB-14 = A/B/C) — else the numeric id. Internal ids stay numeric; this is display
// only, so a rigger reading the app sees the same lug label as the physical GTC chart.
function lugLabel(beam, lugId) {
  const l = beam.offset_lugs.find(x => x.id === Number(lugId));
  return (l && l.chart_lug_label) || String(lugId);
}

// Ballast hole X for an index. Beams may give EXPLICIT positions (`ballast.holes_x_mm`,
// e.g. unequally-spaced pins) — preferred; otherwise the constant first_hole + pitch·i.
function holeXAt(beam, i) {
  const b = beam.ballast;
  return b.holes_x_mm ? b.holes_x_mm[i] : b.first_hole_x_mm + b.pitch_mm * i;
}

// A chart cell the maker struck out ("Not To Be Used" / "PIN ONLY") marks a PROHIBITED lug+position
// combination, not merely an unpriced one. This is distinct from the GTC chart's NUMERIC values,
// which remain a guide only (the moment calc governs balance) — a struck-out cell is a hard stop.
// Wings bolt ON TO the existing counterweight ("LOAD CHART WITH WING WEIGHTS ADDED TO EXISTING
// COUNTERWEIGHT", MR11462 op guide p10), so when they are fitted the amended chart governs — it is
// STRICTER than the base one (MR11462 lug 1 loses E-J, lug 2 loses I-J).
function chartFor(beam, useWing) {
  const alt = useWing && beam.alt_charts && beam.alt_charts.wing_weights;
  return (alt && alt.capacity_kg) || beam.capacity_kg;
}
function positionAllowed(beam, lugId, holeIndex, useWing) {
  const hole = beam.ballast.holes[holeIndex];
  return (chartFor(beam, useWing)[String(lugId)] || {})[hole] != null;
}

// Geometry-driven balance (moment calc is the sole authority; the GTC chart is a guide only).
// The counterweight must balance or OVER-balance the load so the back chain stays in tension and
// holds the rear down. Choose the hole with the LEAST over-balance (smallest balancing load that
// is still >= the load); under-balancing (load-heavy) is unsafe — the back chain would go slack.
function balanceBallast(beam, lugId, loadKg, wingKg) {
  const lug = lugById(beam, lugId);
  const xL = lug.x_mm;
  // Maker-aware structural beam mass: Maxirig self_weight_kg bundles the counterweight, so the
  // structural mass is beam_only_kg (using self_weight_kg would double-count the C/W). The movable
  // ballast/counterweight is beam.ballast_kg for both makers; wing weights add to it when fitted.
  const B = beam.maker === 'Maxirig' ? beam.beam_only_kg : beam.self_weight_kg;
  const P = beam.ballast_kg + (wingKg || 0), cog = beam.beam_cog_x_mm;
  const xBallastMm = xL + (loadKg * xL - B * (cog - xL)) / P;   // ballast X for an EXACT balance
  const n = beam.ballast.holes.length;
  // Only positions the maker rates for THIS lug are candidates — never recommend a struck-out cell.
  // Every lug charts at least one rated position; the fallback keeps this total if that changes.
  const useWing = wingKg > 0;   // wings ride the C/W, so the amended (stricter) chart applies
  let allowed = [];
  for (let i = 0; i < n; i++) if (positionAllowed(beam, lugId, i, useWing)) allowed.push(i);
  const noRatedPositions = !allowed.length;   // data error: a lug with no rated cell at all
  if (noRatedPositions) {
    // Never fail silently — a fully-nulled lug column means bad chart data, not a liftable beam.
    // capacityCheck still rejects every hole here, so the calc fails closed as well as loudly.
    if (typeof console !== 'undefined') console.warn('[beams.json] ' + beam.id + ' lug ' + lugId +
      ' has no rated counterweight position — prohibition filter disabled for this lug.');
    for (let i = 0; i < n; i++) allowed.push(i);
  }
  // Maxirig: the maker chart governs capacity and can sit a few kg under the moment calc, so a position
  // that balances the load may still not be rated for it (MX#OLB4 lug E, 609 kg: 4-6 balances 610 but is
  // charted 605). Prefer positions that pass both; if none does, the moment pick stands and fails on the chart.
  const rated = i => beam.maker !== 'Maxirig' || capacityCheck(beam, lugId, beam.ballast.holes[i], loadKg, useWing).ok;
  let chosen = -1, chosenBL = Infinity, chosenRated = false, maxBL = -Infinity, maxIdx = allowed[0];
  for (const i of allowed) {
    const bl = balancingLoad(beam, lugId, i, wingKg);
    if (bl > maxBL) { maxBL = bl; maxIdx = i; }
    if (bl < loadKg - 0.5) continue;
    const ok = rated(i);
    if (ok !== chosenRated ? ok : bl < chosenBL) { chosenBL = bl; chosen = i; chosenRated = ok; }
  }
  const supported = chosen >= 0;                  // a hole can balance/over-balance the load
  const holeIndex = supported ? chosen : maxIdx;  // else show the rear-most (max C/W moment)
  const balancesKg = balancingLoad(beam, lugId, holeIndex, wingKg);
  return {
    xBallastMm, holeIndex, hole: beam.ballast.holes[holeIndex],
    holeXMm: holeXAt(beam, holeIndex), residualMm: xBallastMm - holeXAt(beam, holeIndex),
    balancesKg, overBalanceKg: balancesKg - loadKg,
    maxBalanceKg: maxBL,                          // most the C/W can balance at this lug
    supported, inRange: supported,                // inRange kept = liftable flag (app.js compat)
    noRatedPositions                              // true = chart data error, filter was bypassed
  };
}

// "Certified" is said only where a certificate is on file (wll_source 'certified'). A maker-stated
// WLL (MR13264) never borrows the word — HJE does not certify these beams.
function capacityLabel(beam) { return beam.wll_source === 'certified' ? 'certified capacity' : 'capacity'; }

// Maxirig fixed-sling pick (Arthur 2026-10-06). The chart's own pick (least WLL-capped capacity that
// carries the load; strict <, first in hole order wins a tie — the pre-levelling rule exactly) stands,
// EXCEPT on a beam that opts in with `level_pick: true` (MR13264 only), where the moment model may
// override it when the chart pick under-balances by more than 2 x the CoG fit RMS:
//  - levelled: recommend the LEVEL position instead — the carrying position with the smallest
//    balancing load still >= the load (slight over-balance tilts rear-down, never forward);
//  - tiltsForward: no carrying position levels the load, so the chart pick stands and the rear sling
//    goes slack — the beam hangs nose-down from the lug (panel shows CAUTION).
// Opt-in, not a tolerance alone: on charts that ARE the maker's balance chart the fitted model misses
// individual cells by more than 2 x RMS (MX#OLB4 lug A 12-14 by 45 kg vs 36; MR11791 lug 3 A by 389
// vs 384), and there the certified chart must stand untouched. A capped-tie chart pick that sits
// REARWARD of the level position over-balances, so it never counts as tilting.
function levelPick(beam, lugId, loadKg, wingKg) {
  const col = chartFor(beam, wingKg > 0)[String(lugId)] || {};
  const wllKg = beam.wll_t * 1000, lugX = lugById(beam, lugId).x_mm;
  const hasMoment = beam.beam_cog_x_mm != null;   // no CoG = no moment model, so no level claim either way
  let level = null, chart = null, maxGovKg = 0, maxLevelKg = null, maxLevelHole = null;
  beam.ballast.holes.forEach((hole, i) => {
    const cellKg = col[hole]; if (cellKg == null) return;   // struck out / NO LIFT
    const govKg = Math.min(cellKg, wllKg);
    const balancesKg = hasMoment ? balancingLoad(beam, lugId, i, wingKg) : null;
    maxGovKg = Math.max(maxGovKg, govKg);
    if (hasMoment && (maxLevelKg === null || balancesKg > maxLevelKg)) { maxLevelKg = balancesKg; maxLevelHole = hole; }
    if (govKg < loadKg) return;
    const holeXMm = holeXAt(beam, i);
    const p = { hole, holeIndex: i, holeXMm, distFromLugMm: holeXMm - lugX, cellKg, govKg, balancesKg };
    if (!chart || govKg < chart.govKg) chart = p;
    if (hasMoment && balancesKg >= loadKg - 0.5 && (!level || balancesKg < level.balancesKg)) level = p;
  });
  const tolKg = Math.max(0.5, 2 * (beam.cog_fit_rms_kg || 0));
  const chartTiltsForward = !!beam.level_pick && !!chart && hasMoment && (loadKg - chart.balancesKg) > tolKg;
  const levelled = chartTiltsForward && !!level;
  return { pick: levelled ? level : chart, levelled, tiltsForward: chartTiltsForward && !level,
           level, chartPick: chart, maxGovKg, maxLevelKg, maxLevelHole, hasMoment, tolKg,
           chartTiltsForward, liftable: !!chart };
}

// Fixed-sling result panel for a Maxirig beam, from levelPick's result. Pure (no DOM) so the wording
// is testable; app.js only assigns it. cls: 'ok' | 'warn' (CAUTION: no rated position levels the load,
// so at the chart position the rear sling goes slack and the beam hangs nose-down) | 'fail'.
function maxirigPanel(b, lugId, load, g, res, useWing) {
  const ok = res.liftable, caution = ok && res.tiltsForward;
  const sl = b.rigging.sling_lengths.find(s => s.lug === lugId) || {};
  const adjustable = !!b.rigging.rear_deg_adjustable;   // lengths follow the chosen rear angle (g)
  const fl = adjustable ? g.frontLen : sl.front_mm, rl = adjustable ? g.rearLen : sl.rear_mm;
  const c = b.cert || {};
  const wllKg = b.wll_t * 1000;
  const pick = res.pick, cp = res.chartPick;
  const lugTxt = lugLabel(b, lugId);   // chart tag (A-E) where the maker letters its lugs
  const capTxt = capacityLabel(b);     // 'certified capacity' only where a certificate is on file
  const kg = v => Math.round(v).toLocaleString();
  const msgs = [];
  const manual = !!res.manual;
  if (!ok && manual && res.notRated) msgs.push(`Position ${res.manualHole} is not rated for lug ${lugTxt} on the maker chart — choose another position.`);
  else if (!ok && manual) msgs.push(`Load ${load.toLocaleString()} kg exceeds the ${capTxt} at position ${pick.hole} (${pick.govKg.toLocaleString()} kg). Choose a position further rear, or Auto.`);
  else if (!ok) msgs.push(`Load ${load.toLocaleString()} kg exceeds the ${capTxt} at lug ${lugTxt} (max ${res.maxGovKg.toLocaleString()} kg${useWing ? ', wing-weights chart' : ''}). Try a lower lug or move the load closer.`);
  if (sl.conflict) msgs.push(`Lug ${lugTxt} rear sling length is UNRESOLVED: ${sl.conflict}`);
  if (useWing) msgs.push('Wing-weights chart in use (2×750 kg wings fitted). Standard chart does not apply.');
  const util = ok ? (load / pick.govKg * 100).toFixed(0) + '%' : '—';
  const levKg = ok ? levellingKg(b, lugId, pick.holeIndex, useWing ? ((b.alt_charts && b.alt_charts.wing_weights && b.alt_charts.wing_weights.added_mass_kg) || 0) : 0) : null;
  const levTxt = levKg != null ? ` (levelling ${levKg.toLocaleString()} kg)` : '';
  const hang = `the rear sling goes slack and the beam hangs nose-down from lug ${lugTxt}`;
  let levelTxt = '';
  if (res.levelled) {
    levelTxt = `<br/>Chart minimum is position ${cp.hole} (${kg(cp.cellKg)} kg) — there ${hang}.`;
  } else if (caution && manual) {
    levelTxt = `<br/>Position ${pick.hole} levels ${kg(pick.balancesKg)} kg — at ${load.toLocaleString()} kg ${hang}.`;
  } else if (caution) {
    levelTxt = `<br/>No position levels ${load.toLocaleString()} kg at lug ${lugTxt} — the most the counterweight levels is ${kg(res.maxLevelKg)} kg (position ${res.maxLevelHole}). At position ${pick.hole} ${hang}.`;
  }
  const html =
    `<strong>${!ok ? 'NOT OK' : caution ? 'CAUTION' : 'OK'}</strong> &nbsp; ` +
    (ok ? `Counterweight position <strong>${pick.hole}</strong>${manual ? ' (manual)' : ''} — ${(pick.distFromLugMm/1000).toFixed(2)} m from lug ${lugTxt}` +
          (res.levelled ? ` (beam level — balances ${kg(pick.balancesKg)} kg)`
            : manual && res.overBalanced ? ` (over-balances by ${kg(res.overKg)} kg — the beam tilts rear-down)`
            : manual && b.level_pick && !caution ? ` (beam level — balances ${kg(pick.balancesKg)} kg)` : '')
        : manual ? `Counterweight position <strong>${res.manualHole}</strong> (manual) cannot be used for this load`
        : 'No rated counterweight position carries this load') +
    `<br/>${capTxt[0].toUpperCase() + capTxt.slice(1)} (lug ${lugTxt}${useWing ? ', wing weights' : ''}): cell <strong>${(ok || (manual && pick)) ? pick.cellKg.toLocaleString() + ' kg' : '—'}</strong>${levTxt} · lug max ${res.maxGovKg.toLocaleString()} kg · WLL ${b.wll_t} t${ok && pick.cellKg > wllKg ? ' (capped at WLL)' : ''} · util ${util}` +
    levelTxt +
    (manual ? `<br/>Recommended (Auto): ${res.autoPick ? 'position ' + res.autoPick.hole : 'no rated position carries this load'}` : '') +
    `<br/>${adjustable ? 'Slings' : 'Fixed slings'}${manual && res.overBalanced ? ' as rigged (level)' : ''} — front ${fl ? (fl/1000).toFixed(2) + ' m @ ' + (g.valid ? g.frontDeg.toFixed(0) + '°' : '—') : '—'} &nbsp; rear ${rl ? (rl/1000).toFixed(2) + ' m @ ' + (g.valid ? g.rearDeg.toFixed(0) + '°' : '—') : '—'} &nbsp; hook ${g.valid ? Math.round(g.hookOffsetMm) + ' mm rear of lug' : '—'}` +
    // Only assert certification when a certificate is actually on file. Beams certified by the
    // supplier without one recorded here simply say nothing — never a defaulted standard number.
    (c.standard ? `<br/><span class="muted">Certified to ${c.standard} · proof cert ${c.proof_cert_no || '—'}${c.proof_date ? ' (' + c.proof_date + ')' : ''} · ${c.model_no || ''} · dwg ${c.drawing_no || '—'}</span>` : '') +
    (msgs.length ? `<div class="muted">${msgs.join('<br/>')}</div>` : '');
  return { cls: !ok ? 'fail' : caution ? 'warn' : 'ok', html };
}

// Manual counterweight position (Arthur 2026-10-07): evaluate the position the user picked instead of
// the recommended one. Same result shape as levelPick (plus manual / autoPick / overBalanced / overKg)
// so the panel and diagram take either. Judged at THIS position only:
//  - struck out / NO LIFT (notRated) or load over the cell capped at WLL (overCapacity) -> not liftable;
//  - tiltsForward (CAUTION, nose-down): only on level_pick beams (MR13264) and only when the load
//    exceeds the balancing load by more than 2 x the CoG fit RMS — on the other beams the maker's chart
//    IS the balance chart, so a cell that carries the load balances it;
//  - overBalanced (rear-down): the balancing load exceeds the load by more than the same tolerance.
function manualPick(beam, lugId, loadKg, holeIndex, wingKg) {
  const auto = levelPick(beam, lugId, loadKg, wingKg);
  const base = Object.assign({}, auto, { manual: true, autoPick: auto.pick, levelled: false,
    tiltsForward: false, overBalanced: false, overKg: 0, notRated: false, overCapacity: false });
  const hole = beam.ballast.holes[holeIndex];
  const cellKg = (chartFor(beam, wingKg > 0)[String(lugId)] || {})[hole];
  if (hole == null || cellKg == null) return Object.assign(base, { pick: null, liftable: false, notRated: true, manualHole: hole });
  const govKg = Math.min(cellKg, beam.wll_t * 1000);
  const holeXMm = holeXAt(beam, holeIndex), lugX = lugById(beam, lugId).x_mm;
  const balancesKg = auto.hasMoment ? balancingLoad(beam, lugId, holeIndex, wingKg) : null;
  const pick = { hole, holeIndex, holeXMm, distFromLugMm: holeXMm - lugX, cellKg, govKg, balancesKg };
  if (govKg < loadKg) return Object.assign(base, { pick, liftable: false, overCapacity: true, manualHole: hole });
  // Rear-down needs the combined CoG rear of BOTH the hook and the front-lug pin: with the hook rear of the
  // lug (older Maxirig beams, ~95-185 mm) the rig swings about the hook, so the hook decides (sweep: MR10577
  // lug 1, 11.5 t @B balances about the lug yet is still ahead of the hook); with the hook FORWARD of the lug
  // (MX#OLB4 lug C, 17.8 mm) a CoG between them leaves the front sling alone carrying, pivoting on the pin —
  // nose-down, not rear-down — so the pin decides. Expressed as the extra load at the lifting point that would
  // bring the CoG to that line; on MR13264 hook and lug coincide, so this equals balancing load - load.
  const gH = fixedSlingGeometry(beam, lugId), hX = gH.valid ? Math.max(gH.hookX, lugX) : lugX;
  const P = beam.ballast_kg + (wingKg || 0), Bm = beam.maker === 'Maxirig' ? beam.beam_only_kg : beam.self_weight_kg;
  const overKg = auto.hasMoment ? (Bm * (beam.beam_cog_x_mm - hX) + P * (holeXMm - hX)) / hX - loadKg : 0;
  // The level position (lightest carrying position that still balances) reads "level" exactly as in Auto,
  // even though it over-balances by up to one position step; only positions REAR of it are over-balanced.
  // Auto's OWN pick, chosen by hand, must read exactly as Auto does (MR11022 lug 1: capped A-G tie, Auto
  // takes A; by hand A must not suddenly "over-balance by 4,601 kg").
  const isAutoPick = !!(auto.pick && auto.pick.hole === hole);
  const levelHere = !!(auto.level && auto.level.hole === hole) || isAutoPick;
  return Object.assign(base, { pick, liftable: true, manualHole: hole, overKg, levelHere,
    tiltsForward: isAutoPick ? auto.tiltsForward : !!beam.level_pick && auto.hasMoment && -overKg > auto.tolKg,
    overBalanced: auto.hasMoment && overKg > auto.tolKg && !levelHere });
}

// Drag snapping for the fixed-sling counterweight (Arthur 2026-10-07: "drag ... like the OLB beams"): the
// RATED position (chart cell present) nearest a beam-x in mm. Struck-out / NO LIFT / PIN ONLY cells are
// skipped, as they are disabled in the dropdown. -1 when the lug rates no position at all.
function snapPosition(beam, lugId, targetXMm, useWing) {
  const col = chartFor(beam, useWing)[String(lugId)] || {};
  let best = -1, bestD = Infinity;
  beam.ballast.holes.forEach((h, i) => {
    if (col[h] == null) return;
    const d = Math.abs(holeXAt(beam, i) - targetXMm);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

// Levelling capacity (Arthur 2026-10-06, shown in brackets next to the chart capacity): the most load
// that both sits within the chart cell (capped at WLL) AND keeps the beam level at that position —
// min(cell, moment-calc balancing load), rounded to the kg, never below 0. Only for beams that opt in
// to the level pick (`level_pick`, MR13264), and only where it is LOWER than the cell by more than the
// model's own fit error (2 x RMS) — where the chart already is the balance load (MR13264 lug 1) the
// bracket would just repeat it. null = print no bracket.
function levellingKg(beam, lugId, holeIndex, wingKg) {
  if (!beam.level_pick || beam.beam_cog_x_mm == null) return null;
  const cellKg = (chartFor(beam, wingKg > 0)[String(lugId)] || {})[beam.ballast.holes[holeIndex]];
  if (cellKg == null) return null;
  const capKg = Math.min(cellKg, beam.wll_t * 1000);
  const levKg = Math.max(0, Math.round(Math.min(capKg, balancingLoad(beam, lugId, holeIndex, wingKg))));   // rounded like every other kg the panel prints
  return (capKg - levKg) > Math.max(0.5, 2 * (beam.cog_fit_rms_kg || 0)) ? levKg : null;
}

// Structural ceiling = the beam WLL. The per-cell GTC chart value is informational only (a guide).
// Maxirig branch: the per-cell value is a CERTIFIED capacity (governing), still capped at WLL.
function capacityCheck(beam, lugId, hole, loadKg, useWing) {
  const wllKg = beam.wll_t * 1000;
  const capacityKg = (chartFor(beam, useWing)[String(lugId)] || {})[hole];   // chart cell value
  if (beam.maker === 'Maxirig') {
    const cellKg = (capacityKg == null) ? null : Math.min(capacityKg, wllKg);   // certified cell, capped at WLL
    const governingKg = (cellKg == null) ? 0 : cellKg;
    let ok = true, reason = '';
    if (!(loadKg > 0)) { ok = false; reason = 'invalid_load'; }
    else if (cellKg == null) { ok = false; reason = 'not_rated'; }   // PIN ONLY / DO NOT USE cell
    else if (loadKg > governingKg) { ok = false; reason = loadKg > wllKg ? 'over_wll' : 'over_chart'; }
    return { ok, capacityKg, governingKg, wllKg, utilisation: governingKg ? loadKg / governingKg : null,
      reason, capacitySource: 'certified_chart' };
  }
  let ok = true, reason = '';
  if (!(loadKg > 0)) { ok = false; reason = 'invalid_load'; }
  // A struck-out cell is a maker PROHIBITION on this lug+position pair, so it fails outright. The
  // numeric cells stay advisory for GTC (moment calc governs balance) — only the strike-out binds.
  else if (capacityKg == null) { ok = false; reason = 'not_rated'; }
  else if (loadKg > wllKg) { ok = false; reason = 'over_wll'; }
  return { ok, capacityKg, wllKg, utilisation: wllKg ? loadKg / wllKg : null, reason, capacitySource: 'wll' };
}

// Fixed two-leg sling to a single hook (Maxirig): front sling (front_mm) at the chosen offset lug,
// rear sling (rear_mm) at the rear lift lug, beam level when loaded. The hook is the two-circle
// intersection above the beam. Returns both leg lengths, leg angles from horizontal, the hook
// position (datum x, height above the lug line) and the hook offset (toward rear) of the front lug.
// A beam whose maker limits the rear angle rather than fixing the slings (MR13264, GA "MAX 60°")
// carries rigging.rear_deg_adjustable {default, min, max}: the front leg hangs plumb over the lug and
// both lengths follow from the chosen rear angle (Arthur 2026-10-06: default = the printed pairs at 60°, never above 60°, may be reduced).
// Every other beam ignores rearDegIn and keeps its stored sling pair.
function rearDegFor(beam, rearDeg) {
  const a = beam.rigging && beam.rigging.rear_deg_adjustable;
  if (!a) return null;
  const d = (rearDeg == null || !isFinite(rearDeg)) ? a.default : Number(rearDeg);
  return Math.max(a.min, Math.min(a.max, d));
}
function fixedSlingGeometry(beam, lugId, rearDegIn) {
  const lug = lugById(beam, lugId);
  const sl = (beam.rigging && beam.rigging.sling_lengths || []).find(s => s.lug === Number(lugId));
  const adj = rearDegFor(beam, rearDegIn);
  if (!lug || (!sl && adj === null)) return { valid: false };
  const xL = lug.x_mm, xR = beam.back_lug_x_mm, R = xR - xL;
  const t = adj === null ? 0 : adj * Math.PI / 180;
  const frontLen = adj === null ? sl.front_mm : R * Math.tan(t);
  const rearLen = adj === null ? sl.rear_mm : R / Math.cos(t);
  const hookX = xL + (R * R + frontLen * frontLen - rearLen * rearLen) / (2 * R);
  const disc = frontLen * frontLen - (hookX - xL) * (hookX - xL);
  const valid = R > 0 && disc >= 0;
  const hookY = valid ? Math.sqrt(disc) : 0;
  const frontDeg = Math.atan2(hookY, Math.abs(hookX - xL)) * 180 / Math.PI;
  const rearDeg = Math.atan2(hookY, Math.abs(xR - hookX)) * 180 / Math.PI;
  return { valid, frontLen, rearLen, frontDeg, rearDeg, hookX, hookY, hookOffsetMm: hookX - xL, rearDegSet: adj };
}

function slingGeometry(beam, lugId, angleDeg) {
  const lug = lugById(beam, lugId);
  // GTC beams carry min_backchain_angle_deg; Maxirig (chain-block mode) does not — default to 30°.
  const min = beam.min_backchain_angle_deg != null ? beam.min_backchain_angle_deg : 30;
  let a = (angleDeg == null) ? min : angleDeg;
  let clamped = false;
  if (a < min) { a = min; clamped = true; }   // rear sling must be at least this steep
  if (a > 89) { a = 89; clamped = true; }      // cannot reach vertical (that is the top sling)
  const runMm = beam.back_lug_x_mm - lug.x_mm;
  const rad = a * Math.PI / 180;
  const headHeightMm = runMm * Math.tan(rad);
  return {
    runMm, angleDeg: a, headHeightMm,
    topSlingMm: headHeightMm,
    backChainMm: Math.sqrt(headHeightMm * headHeightMm + runMm * runMm),
    angleClamped: clamped
  };
}

// Combined CoG (load + beam + ballast) as a beam-x coordinate (mm from load point).
function combinedCogX(beam, lugId, loadKg, holeIndex, wingKg) {
  // Maker-aware masses (see balanceBallast): Maxirig structural mass = beam_only_kg; the C/W is
  // beam.ballast_kg (+ wing weights when fitted). The certified chart still governs CAPACITY.
  const B = beam.maker === 'Maxirig' ? beam.beam_only_kg : beam.self_weight_kg;
  const P = beam.ballast_kg + (wingKg || 0);
  const xBallast = holeXAt(beam, holeIndex);
  const total = loadKg + B + P;
  return (loadKg * 0 + B * beam.beam_cog_x_mm + P * xBallast) / total;
}

// Two-leg suspension: front (top) sling length T to the offset lug, rear leg length Lr
// (chain block) to the rear lug. The beam tilts to equilibrium (combined CoG under the hook).
// Returns geometry incl. tilt, both sling angles, the rear-leg length that levels the beam,
// and world positions (hook at origin, y UP, mm) for drawing.
function suspensionGeometry(beam, lugId, holeIndex, loadKg, headMm, rearLegMm, wingKg) {
  const lug = lugById(beam, lugId);
  const xL = lug.x_mm;
  const R = beam.back_lug_x_mm - xL;            // offset lug -> rear lug along beam
  const T = headMm, Lr = rearLegMm;
  // Wings ride the C/W, so they MUST be in the CoG here — omitting them tilts the solved geometry
  // and reports a false angle failure on a rig that is actually level.
  const c = combinedCogX(beam, lugId, loadKg, holeIndex, wingKg) - xL;   // CoG distance from offset lug

  const cosA = (T * T + R * R - Lr * Lr) / (2 * T * R);
  const valid = cosA >= -1 && cosA <= 1;        // triangle closes (legs taut, not over/under)
  const alpha = Math.acos(Math.max(-1, Math.min(1, cosA)));      // angle at offset lug (HAB)
  const beta = Math.atan2(T * Math.cos(alpha) - c, T * Math.sin(alpha)); // beam tilt, +=rear up
  const frontAngle = beta + alpha;              // front sling, from horizontal
  const LrLevel = Math.sqrt(Math.max(0, T * T + R * R - 2 * R * c)); // rear leg that gives beta=0

  // world positions (hook at origin, y up)
  const hook = { x: 0, y: 0 };
  const A = { x: hook.x - T * Math.cos(frontAngle), y: hook.y - T * Math.sin(frontAngle) };
  const dir = { x: Math.cos(beta), y: Math.sin(beta) };        // beam unit vector (A -> rear)
  const Bp = { x: A.x + R * dir.x, y: A.y + R * dir.y };
  const rearAngle = Math.atan2(Math.abs(hook.y - Bp.y), Math.abs(hook.x - Bp.x)); // rear sling incline from horizontal

  return {
    R, T, Lr, c, valid,
    tiltDeg: beta * 180 / Math.PI,
    // rear leg's angle once this rig is LEVEL (hook plumb over the CoG): what the maker's back-chain limit is drawn
    // at. It does not move with tilt, so the load end may rise freely and letting out the block hides no steep rig.
    // A top sling shorter than the CoG offset c can never hang level: Infinity fails every limit.
    canLevel: Math.abs(c) < T,
    rearLevelDeg: Math.abs(c) < T ? Math.atan2(Math.sqrt(T * T - c * c), R - c) * 180 / Math.PI : Infinity,
    frontAngleDeg: frontAngle * 180 / Math.PI,
    rearAngleDeg: rearAngle * 180 / Math.PI,
    LrLevel,
    level: Math.abs(beta) < 0.0017,             // ~0.1 deg
    hook, lugA: A, beta, xL                      // for the diagram (mm, y up)
  };
}

// GTC chart guide: the chart's nearest usable C/W position for a load. The printed chart can
// differ from the moment calculation (it is a guide); the moment calc is authoritative for balance.
// A Maxirig chart also governs capacity, so there only cells that carry the load count (null if none does).
function chartGuide(beam, lugId, loadKg, useWing) {
  // Must follow the SAME chart as the prohibition rule, or the guide can name a position the
  // governing chart strikes out — exactly what "a struck-out cell is a hard stop" forbids.
  const col = chartFor(beam, useWing)[String(lugId)];
  if (!col) return null;
  let best = null;
  beam.ballast.holes.forEach((h, i) => {
    const c = col[h];
    if (beam.maker === 'Maxirig' && c < loadKg) return;
    if (c != null && (best === null || Math.abs(c - loadKg) < Math.abs(best.cap - loadKg)))
      best = { hole: h, holeIndex: i, cap: c };
  });
  return best;
}

// Static sling/leg tensions: rigid beam suspended from the hook by the front (top) sling at the
// offset lug and the rear leg at the rear lug. Solve  T_front·û_front + T_rear·û_rear = (0, W)
// using the LIVE sling directions, so tensions track tilt / chain-block changes. W = total kgf.
// At perfect balance the front sling is vertical over the combined CoG -> front ≈ W, rear ≈ 0.
function slingTensions(su, totalKg) {
  if (!su || !su.valid) return { valid: false };
  const A = su.lugA;                                        // front lug (world, y up), hook at origin
  const B = { x: A.x + su.R * Math.cos(su.beta), y: A.y + su.R * Math.sin(su.beta) };  // rear lug
  const unit = v => { const m = Math.hypot(v.x, v.y) || 1; return { x: v.x / m, y: v.y / m }; };
  const uf = unit({ x: -A.x, y: -A.y });                    // front lug -> hook
  const ur = unit({ x: -B.x, y: -B.y });                    // rear lug -> hook
  const det = uf.x * ur.y - ur.x * uf.y;
  let frontKg = det ? -ur.x * totalKg / det : totalKg;
  let rearKg = det ? uf.x * totalKg / det : 0;
  const slackFront = frontKg < -1, slackRear = rearKg < -1;  // a sling cannot push
  frontKg = Math.max(0, frontKg); rearKg = Math.max(0, rearKg);
  const G = 9.80665 / 1000;                                 // kgf -> kN
  return {
    valid: true, frontKg, rearKg, slackFront, slackRear,
    frontKN: frontKg * G, rearKN: rearKg * G, frontT: frontKg / 1000, rearT: rearKg / 1000
  };
}

// Inverse of balance: the load that the beam balances when ballast sits at holeIndex (0=A).
function balancingLoad(beam, lugId, holeIndex, wingKg) {
  const lug = lugById(beam, lugId);
  const xL = lug.x_mm;
  const xBallast = holeXAt(beam, holeIndex);
  const B = beam.maker === 'Maxirig' ? beam.beam_only_kg : beam.self_weight_kg;   // maker-aware mass (see balanceBallast)
  const P = beam.ballast_kg + (wingKg || 0);
  return (B * (beam.beam_cog_x_mm - xL) + P * (xBallast - xL)) / xL;
}

// Assess a user-chosen ballast hole (used when dragging the counterweight).
function evaluateHole(beam, lugId, holeIndex, loadKg, angleDeg, wingKg) {
  const useWing = wingKg > 0;
  const hole = beam.ballast.holes[holeIndex];
  const holeXMm = holeXAt(beam, holeIndex);
  const balancingLoadKg = balancingLoad(beam, lugId, holeIndex, wingKg);
  const overBalanceKg = balancingLoadKg - loadKg;        // >0 = C/W heavy -> back chain restrains
  const supported = overBalanceKg >= -0.5;               // this hole balances or over-balances
  const residualMm = balanceBallast(beam, lugId, loadKg, wingKg).xBallastMm - holeXMm;
  const capacity = capacityCheck(beam, lugId, hole, loadKg, useWing);
  const geometry = slingGeometry(beam, lugId, angleDeg);
  const messages = [];
  if (capacity.reason === 'invalid_load') messages.push('Enter a load greater than 0.');
  if (capacity.reason === 'over_wll') messages.push('Load exceeds beam WLL (' + capacity.wllKg + ' kg).');
  if (capacity.reason === 'not_rated') messages.push('Position ' + hole + ' is struck out for lug ' +
    lugLabel(beam, lugId) + ' on the maker chart — this combination must not be used. Choose a rated position.');
  if (capacity.reason === 'over_chart') messages.push('Load exceeds the ' + capacityLabel(beam) + ' for lug ' +
    lugLabel(beam, lugId) + ' at position ' + hole + ' (' + capacity.governingKg.toFixed(0) + ' kg).');
  if (!supported) {
    // Only send the operator rearward if a RATED position actually balances more than this one —
    // on lugs whose rear positions are all struck out, "move toward the rear" points at prohibited
    // holes, which is the opposite of what the chart says.
    const heavier = beam.ballast.holes.some((h, i) => positionAllowed(beam, lugId, i, useWing) &&
      balancingLoad(beam, lugId, i, wingKg) > balancingLoadKg + 0.5);
    messages.push('Hole ' + hole + ' balances only ' + balancingLoadKg.toFixed(0) +
      ' kg — under the ' + loadKg + ' kg load (counterweight too light here; back chain would go slack). ' +
      (heavier ? 'Move the counterweight toward the rear.'
               : 'No rated position at lug ' + lugLabel(beam, lugId) + ' balances this load — use a different offset lug.'));
  }
  else if (overBalanceKg > 1) messages.push('Counterweight over-balances by ' + overBalanceKg.toFixed(0) +
    ' kg — the back chain restrains the residual.');
  if (geometry.angleClamped) messages.push(
    'Back-chain angle adjusted to ' + geometry.angleDeg + '° (min ' + beam.min_backchain_angle_deg + '°).');
  return { holeIndex, hole, holeXMm, balancingLoadKg, overBalanceKg, supported, residualMm,
           inRange: supported, capacity, geometry, ok: supported && capacity.ok, messages };
}

function selectConfig(beam, lugId, loadKg, angleDeg) {
  const balance = balanceBallast(beam, lugId, loadKg);
  const capacity = capacityCheck(beam, lugId, balance.hole, loadKg);
  const geometry = slingGeometry(beam, lugId, angleDeg);
  const messages = [];
  if (capacity.reason === 'invalid_load') messages.push('Enter a load greater than 0.');
  if (capacity.reason === 'over_wll') messages.push('Load exceeds beam WLL (' + capacity.wllKg + ' kg).');
  if (capacity.reason === 'not_rated') messages.push('No rated counterweight position at lug ' + lugLabel(beam, lugId) +
    ' balances this load — the positions that would balance it are struck out on the maker chart.');
  if (capacity.reason === 'over_chart') messages.push('Load exceeds the ' + capacityLabel(beam) + ' for lug ' +
    lugLabel(beam, lugId) + ' at position ' + balance.hole + ' (' + capacity.governingKg.toFixed(0) + ' kg).');
  if (!balance.supported) messages.push(
    'Counterweight cannot balance this load at this lug — even the rear-most position only balances ' +
    balance.maxBalanceKg.toFixed(0) + ' kg. Try a different offset lug.');
  else if (balance.overBalanceKg > 1) messages.push('Set ballast at hole ' + balance.hole +
    ' (balances ' + balance.balancesKg.toFixed(0) + ' kg); back chain restrains the ' +
    balance.overBalanceKg.toFixed(0) + ' kg over-balance.');
  if (geometry.angleClamped) messages.push('Back-chain angle adjusted to ' + geometry.angleDeg + '° (min ' + beam.min_backchain_angle_deg + '°).');
  return { ok: capacity.ok && balance.supported, hole: balance.hole, balance, capacity, geometry, messages };
}

// Max usable load at a lug = the most the counterweight can balance (rear-most hole, by moment
// calc), capped at the beam WLL. Used to default the load input when a lug is picked.
function maxWllAtLug(beam, lugId, wingKg) {
  const wllKg = (beam.wll_t || 0) * 1000;
  const useWing = wingKg > 0;
  let maxBal = 0;
  // Only RATED positions count: a load reachable solely from a struck-out position is not usable,
  // and offering it as the default would open the tool on a load no legal position can balance.
  for (let i = 0; i < beam.ballast.holes.length; i++) {
    if (positionAllowed(beam, lugId, i, useWing)) maxBal = Math.max(maxBal, balancingLoad(beam, lugId, i, wingKg));
  }
  return wllKg ? Math.min(maxBal, wllKg) : maxBal;
}

// Build the reference load-chart table HTML for a beam (pure — no DOM).
// Rows = counterweight positions printed top-to-bottom as on the source chart:
// Maxirig prints rear-most / max-capacity first: reversed where positions ascend from the load end
// (most of the fleet), native where A is already the rear-most (MR11022, MR13264). GTC: native order.
// Columns = rated lugs. A cell shows its capacity in kg (thousands separator), or a special
// text (PIN ONLY / DO NOT USE / capacity note) from chart_cells_note, or "Not To Be Used" for
// an unrated (null) cell with no note. opts: { useWing, selLugId, recHole } — selLugId shades
// the lug column and recHole shades the recommended position row (both set only after a Calculate).
function chartTableHtml(beam, opts) {
  opts = opts || {};
  const alt = opts.useWing && beam.alt_charts && beam.alt_charts.wing_weights;
  const chart = alt ? alt.capacity_kg : beam.capacity_kg;
  const notes = (alt ? alt.chart_cells_note : beam.chart_cells_note) || {};
  const isMax = beam.maker === 'Maxirig';
  const lugIds = Object.keys(chart);
  const nH = beam.ballast.holes.length;
  const ascending = holeXAt(beam, nH - 1) > holeXAt(beam, 0);
  const holes = (isMax && ascending) ? beam.ballast.holes.slice().reverse() : beam.ballast.holes.slice();
  const cert = beam.wll_source === 'certified';
  const header = isMax
    ? (alt ? (cert ? 'Certified wing-weights chart' : 'Wing-weights chart')
           : (cert ? 'Certified capacity chart' : 'Capacity chart')) + ' (governing)' +
      (beam.level_pick ? ' — levelling capacity in brackets' : '')
    : 'GTC chart (guide only — moment calc governs balance)';
  const wKg = alt ? (alt.added_mass_kg || 0) : 0;
  const selLug = opts.selLugId != null ? String(opts.selLugId) : null;
  const recHole = opts.recHole != null ? String(opts.recHole) : null;
  const cell = (lug, h) => {
    const note = notes[lug] && notes[lug][h];
    if (note) return { txt: note, special: true };
    const v = chart[lug] ? chart[lug][h] : undefined;
    if (v == null) return { txt: 'Not To Be Used', special: true };
    const lev = isMax ? levellingKg(beam, Number(lug), beam.ballast.holes.indexOf(h), wKg) : null;
    return { txt: Number(v).toLocaleString() + (lev != null ? `<br/><span class="lev">(${lev.toLocaleString()})</span>` : ''), special: false };
  };
  const thead = '<tr><th class="poscol">C/W Pos</th>' +
    lugIds.map(l => `<th class="${l === selLug ? 'sel' : ''}">Lug ${lugLabel(beam, l)}</th>`).join('') + '</tr>';
  const rows = holes.map(h => {
    const tds = lugIds.map(l => {
      const c = cell(l, h);
      const cls = [c.special ? 'special' : '', l === selLug ? 'sel' : ''].filter(Boolean).join(' ');
      return `<td class="${cls}">${c.txt}</td>`;
    }).join('');
    return `<tr class="${h === recHole ? 'recrow' : ''}"><th class="poscol">${h}</th>${tds}</tr>`;
  }).join('');
  return `<div class="chart-hdr">${header}</div>` +
    `<div class="refchart-wrap"><table class="refchart"><thead>${thead}</thead><tbody>${rows}</tbody></table></div>`;
}

// Requirement-first finder: given a load and a required offset (metres), return the beams that can
// rig the lift, each reported at its smallest qualifying-offset lug. A lug qualifies only if the
// offset is met AND the load is within capacity AND a counterweight position balances it AND the
// recommended rig keeps the rear sling < 60 deg and the beam tilt acceptable (tiltOk). All beams are judged in
// the counterweight-balancing (moment) sense; capacity ceiling is WLL for GTC, the certified cell
// for Maxirig. Sorted smallest-suitable-first (ascending WLL, rear-angle tie-break). Pure, no DOM.
function findSuitableBeams(beams, loadKg, offsetM) {
  if (!(loadKg > 0) || !(offsetM > 0)) return [];
  const REAR_MAX = 60;
  const out = [];
  for (const beam of beams) {
    // qualifying lugs, smallest offset first
    const lugs = beam.offset_lugs.filter(l => l.offset_m >= offsetM).sort((a, b) => a.offset_m - b.offset_m);
    for (const lug of lugs) {
      const bal = balanceBallast(beam, lug.id, loadKg, 0);
      if (!bal.supported) continue;                       // counterweight can't balance the load here
      // finder judges the base, no-wing configuration (wings are operator opt-in, MR11462 only), so the rating stays self-consistent
      const cap = capacityCheck(beam, lug.id, bal.hole, loadKg, false);
      if (!cap.ok) continue;                              // over WLL / over certified cell / not rated
      // recommended rig: head at the 8 m soft cap clamped into the rear-angle window, beam levelled
      const rig = resolveRig(beam);
      const run = beam.back_lug_x_mm - lug.x_mm;
      if (!(run > 0)) continue;
      const su = solveHeadMm(beam, lug.id, bal.holeIndex, loadKg, 0).su;
      if (!su.valid) continue;                            // legs can't close a triangle
      if (su.rearAngleDeg >= REAR_MAX) continue;          // rear sling must be < 60 deg
      if (!tiltOk(su.tiltDeg)) continue;
      const fr = rig.front_sling_deg;
      if (su.frontAngleDeg < fr.min - 0.5 || su.frontAngleDeg > fr.max + 0.5) continue;  // front sling must sit in the app's acceptance window (else it opens NOT OK)
      out.push({
        beam, lugId: lug.id, offsetM: lug.offset_m,
        capacityKg: beam.maker === 'Maxirig' ? cap.governingKg : cap.wllKg,
        holeIndex: bal.holeIndex, hole: bal.hole,
        rearAngleDeg: su.rearAngleDeg, tiltDeg: su.tiltDeg, wll_t: beam.wll_t
      });
      break;                                              // report the smallest suitable lug only
    }
  }
  out.sort((a, b) => a.wll_t - b.wll_t || a.rearAngleDeg - b.rearAngleDeg);
  return out;
}

if (typeof module !== 'undefined') module.exports = { tiltOk, lugById, lugLabel, levelPick, manualPick, snapPosition, levellingKg, capacityLabel, maxirigPanel, solveHeadMm, balanceBallast, positionAllowed, chartFor, capacityCheck, slingGeometry, balancingLoad, evaluateHole, selectConfig, combinedCogX, suspensionGeometry, slingTensions, chartGuide, maxWllAtLug, fixedSlingGeometry, chartTableHtml, resolveRig, findSuitableBeams };
