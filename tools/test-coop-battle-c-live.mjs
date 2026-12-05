// Battle-C live acceptance (co-op 1-a): one full scripted round, two real
// accounts, real UI/RPC paths. Asserts the core spec claims:
//   1. same-side join (both humans land on team A / force 1)
//   2. per-unit ownership: acting on a mate's unit is server-rejected
//   3. full-round lifecycle: movement → reaction → fire → physical → heat →
//      round 2 (async design survives contact)
//   4. mid-match rejoin lands back in the live game (issue found 6 Oct)
// Not committed until the battle passes (step-0 gate).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('/Users/mattperkins/.hermes/hermes-agent/node_modules/playwright');
import { activeScreen, drivePhase, physicalActionEvaluate, rollInitiativeFor, approachEvaluate, reactionActionEvaluate, weaponActionEvaluate } from './step0-common.mjs';
import { auditPhysicalContract, evaluatePhysicalContract } from './physical-contract.mjs';
const BASE = process.env.SHOT_URL || 'http://127.0.0.1:8080/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const failures = [];
const log = (...a) => console.log(...a);
const check = (label, ok, detail = '') => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label + (detail ? ` — ${detail}` : ''));
};

const browser = await chromium.launch({ headless: true, channel: 'chrome', args: ['--no-sandbox'] });
const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const A = await ctxA.newPage();   // tester1, seat 1 (host)
const B = await ctxB.newPage();   // tester2, seat 2

const errA = [], errB = [];
const errTag = new Map([[errA, 'A:'], [errB, 'B:']]);
function attachErrs(p, bag, tag) {
  errTag.set(bag, tag);
  p.on('pageerror', e => bag.push(`${tag} PAGEERROR: ${e.message}`));
  p.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') bag.push(`${tag} CONSOLE: ${m.text()}`); });
}
for (const [p, bag] of [[A, errA], [B, errB]]) {
  attachErrs(p, bag, errTag.get(bag));
  // The lobby's ready toggle routes through confirm(); with no handler
  // Playwright auto-DISMISSES dialogs, so every scripted ready-up silently
  // returned without writing anything (the 27 Nov "1:false 2:true 3:true"
  // deadlock). Accepting here mirrors a human clicking OK.
  p.on('dialog', d => d.accept().catch(() => {}));
}

async function signIn(page, user, pass) {
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
  await page.fill('#login-username', user);
  await page.fill('#login-password', pass);
  await page.click('#btn-login');
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    if (await activeScreen(page) === 'menu-screen') return;
    await sleep(250);
  }
  throw new Error(`Could not sign in as ${user}`);
}

try {
  await signIn(A, 'tester1', '123456');
  await signIn(B, 'tester2', '123456');
  log('— both accounts signed in —');

  // ---------- create + join (assertion 1) ----------
  await A.evaluate(() => { window.confirm = () => true; });
  await A.evaluate(async () => { handleCreateCoop(); });
  await sleep(500);
  // Brawler doctrine (physicalWeight 1.65, rangeOffset -3): the AI closes to
  // melee instead of shooting from across the sheet. Product knob, same one a
  // human picks in the coop setup panel.
  await A.evaluate(() => { const p = document.getElementById('coop-personality-select'); if (p) p.value = 'brawler'; const d = document.getElementById('coop-difficulty-select'); if (d) d.value = 'advanced'; });
  await A.evaluate(async () => { await handleCreateConfiguredCoop(); });
  await sleep(9000);
  let gameCode = await A.evaluate(() => currentGameCode || document.getElementById('lobby-code')?.textContent?.trim() || null);
  if (!gameCode) gameCode = await A.evaluate(async () => { const { data } = await db.from('btech_games').select('game_code').eq('id', currentGameId).single(); return data?.game_code || null; });
  const gameId = await A.evaluate(() => currentGameId);
  check('coop match created', Boolean(gameId) && Boolean(gameCode), 'code ' + gameCode);

  await B.evaluate(() => { window.confirm = () => true; });
  await B.fill('#join-code', gameCode);
  await B.evaluate(() => handleJoinGame());
  await sleep(8000);
  const seatB = await B.evaluate(() => mySeatNumber);
  const teamOf = page => page.evaluate(async () => { const { data } = await db.from('btech_games').select('state').eq('id', currentGameId).single(); const st = typeof data.state === 'string' ? JSON.parse(data.state) : data.state; return btBuildTeamModel(st).forceOfSeat(mySeatNumber); });
  const teamA = await teamOf(A); const teamB = await teamOf(B);
  check('1. same-side join: both humans on force 1', teamA === '1' && teamB === '1' && seatB === 2, `A force ${teamA} / B force ${teamB} seat ${seatB}`);

  // ---------- issue #18: lobby headcount must exclude the AI teammate row ----------
  const lobbyStatusA = await A.evaluate(() => document.getElementById('lobby-status')?.textContent || '(missing)');
  check('#18: full coop force reads 2/2 human (AI not counted)', /2\/2 human/.test(lobbyStatusA) && !/[3-9]\/2/.test(lobbyStatusA), lobbyStatusA);

  // ---------- hangars + REAL deploy (issue #28: every seat completes its own) ----------
  // Hexes computed from deployment_zones via deploymentZoneContains — never
  // hardcoded. Every roster unit is placed and the blob is re-read to prove
  // each seat's placements landed BEFORE ready is attempted.
  const deploySection = async (page, hangarId, unitId) => {
    return page.evaluate(async ({ hangarId, unitId }) => {
      await saveSkirmishHangar([{ id: hangarId, unit_id: unitId, pilot: { id: 'pilot-' + hangarId, name: 'MechWarrior', gunnery: 4, piloting: 5 } }], [hangarId]);
      await loadLobbyUI();
      const { data: game } = await db.from('btech_games').select('state').eq('id', currentGameId).single();
      const st = typeof game.state === 'string' ? JSON.parse(game.state) : game.state;
      const roster = st.rosters[String(mySeatNumber)] || [];
      // Hexes must satisfy the SAME gates the SQL RPC enforces: inside zone
      // AND passable terrain (building/impassable/magma are rejected server-side).
      const blocked = ['building', 'impassable', 'magma_liquid'];
      // Force-contact placement: rank zone hexes by distance to the NEAREST
      // enemy deploy hex (positions are known at creation) instead of taking
      // first-found row-major, which dropped us on the far corner ~9 hexes
      // from the AI — melee was structurally out of reach in R1.
      const enemies = (st.deployment_positions || {})['3'] || [];
      const hexDist = (a, b) => { const ax = p => [p[0] - ((p[1] - (p[1] & 1)) >> 1), p[1]]; const [x1, y1] = ax(a), [x2, y2] = ax(b); const dx = x2 - x1, dy = y2 - y1; return (Math.abs(dx) + Math.abs(dy) + Math.abs(dx + dy)) / 2; };
      const cands = [];
      for (let r = 0; r < 24; r++)
        for (let c = 0; c < 20; c++)
          if (deploymentZoneContains(mySeatNumber, c, r, st) && !blocked.includes(terrainStatusAt(c, r).terrain)
              && !Object.values(st.deployment_positions || {}).some(list => (list || []).some(p => p.col === c && p.row === r))) {
            const d = enemies.length ? Math.min(...enemies.map(e => hexDist([c, r], [e.col, e.row]))) : 0;
            cands.push({ hex: [c, r], d });
          }
      cands.sort((a, b) => a.d - b.d);
      const hexes = cands.slice(0, roster.length).map(h => h.hex);
      if (hexes.length < roster.length) return { ok: false, why: 'zone yielded ' + hexes.length + ' hexes for ' + roster.length + ' units' };
      const msgs = [];
      for (let i = 0; i < roster.length; i++) {
        await selectLobbyDeploymentUnit(i);
        await placeLobbyDeployment(hexes[i][0], hexes[i][1]);
        msgs.push('[' + hexes[i].join(',') + '] ' + (document.getElementById('deployment-message')?.textContent || '(no msg)').slice(0, 90));
      }
      const { data: g2 } = await db.from('btech_games').select('state').eq('id', currentGameId).single();
      const st2 = typeof g2.state === 'string' ? JSON.parse(g2.state) : g2.state;
      const placed = (st2.deployment_positions || {})[String(mySeatNumber)] || [];
      return { ok: placed.length === roster.length, why: 'seat ' + mySeatNumber + ': ' + placed.length + '/' + roster.length + ' placed; msgs: ' + msgs.join(' | ') };
    }, { hangarId, unitId });
  };
  const depA = await deploySection(A, 'bc-a1', 'wolverine-wvr-6k');
  log('  deploy A (host): ' + (depA.ok ? 'ok' : 'PROBE FAIL') + ' — ' + depA.why);
  const depB = await deploySection(B, 'bc-b1', 'centurion-cn9-a');
  log('  deploy B (guest): ' + (depB.ok ? 'ok' : 'PROBE FAIL') + ' — ' + depB.why);
  check('3. every seat completed its own deployment (blob truth)', depA.ok && depB.ok, depA.why + ' / ' + depB.why);
  if (!depA.ok || !depB.ok) throw new Error('deployment probe failed (gate the ready stage on it)');
  await sleep(600);

  // ---------- ready: per-seat protocol (1a build). Each human readies their
  // own seat via #btn-ready. The old rig clicked the host's seat-2 panel
  // toggle instead — which is a SINGLE-SEAT toggle rendered "Unready" once the
  // guest had already self-readied, so the host never readied its own seat and
  // every run deadlocked at "1:false". Host self-ready is the missing step.
  await B.evaluate(() => document.getElementById('btn-ready').click());
  await sleep(1200);
  await A.evaluate(async () => { await loadLobbyUI(); });
  await A.evaluate(() => {
    const btn = document.getElementById('btn-ready');
    if (!btn) throw new Error('host self-ready button (#btn-ready) missing');
    btn.click();
  });
  await sleep(1200);
  const readyRows = await A.evaluate(async () => (await db.from('btech_players').select('seat_number,ready').eq('game_id', currentGameId).order('seat_number')).data.map(r => `${r.seat_number}:${r.ready}`).join(' '));
  check('both humans self-readied (per-seat protocol)', /2:true/.test(readyRows) && /1:true/.test(readyRows), readyRows);

  // ---------- start (assertion: no ammo deadlock for AI) ----------
  await A.evaluate(async () => { await handleStartGame(); });
  await sleep(2500);
  const started = await A.evaluate(async () => {
    const { data } = await db.from('btech_games').select('status,current_phase,state').eq('id', currentGameId).single();
    const st = typeof data.state === 'string' ? JSON.parse(data.state) : data.state;
    // uac5-class bins are single-load-type ammo: specialAmmoLoadTypes()==[] so
    // their loadType stays undefined BY DESIGN (BT-Z4MH: the old raw
    // '=undefined' check failed on them). What can deadlock round 1 is a
    // pending setup-required bin — measured with the shipped predicate.
    let pending = 'probe-unavailable';
    try {
      pending = (st.mech_instances || []).filter(m => m.owner === 3)
        .flatMap(m => (m.ammoBins || []).filter(b => ammoSetupRequiredForBin(b)))
        .map(b => `${b.type}=${b.loadType}`);
    } catch (e) { pending = 'probe-error: ' + e.message; }
    return { status: data.status, phase: data.current_phase, pendingAiAmmo: pending };
  });
  check('match enters play, no pending AI setup-ammo blocks round 1', started.status === 'in-progress' && Array.isArray(started.pendingAiAmmo) && started.pendingAiAmmo.length === 0, JSON.stringify(started));

  // Everything below is only meaningful in live play: a lobby-stuck game
  // produced falsely-green "fired/moved" evidence in an earlier run. Abort.
  if (started.status !== 'in-progress') throw new Error('GAME NEVER STARTED (' + JSON.stringify(started) + ') — play-phase checks skipped as meaningless');

  await B.evaluate(async () => { await loadGameState(); });
  await A.evaluate(async () => {
    const mine = mechInstances.filter(m => m.owner === 1);
    for (const m of mine) for (const b of (m.ammoBins || []).filter(x => ammoSetupRequiredForBin(x))) {
      const k = `${m.instanceId}:${b.id}`; setRoundOneAmmoChoice(k, 'standard'); await submitRoundOneAmmoLoadout(k);
    }
  });
  await B.evaluate(async () => {
    const mine = mechInstances.filter(m => m.owner === 2);
    for (const m of mine) for (const b of (m.ammoBins || []).filter(x => ammoSetupRequiredForBin(x))) {
      const k = `${m.instanceId}:${b.id}`; setRoundOneAmmoChoice(k, 'standard'); await submitRoundOneAmmoLoadout(k);
    }
  });
  await sleep(600);

  // ---------- initiative rolled by the GUEST (issue-21 either-pilot claim) ----------
  await B.evaluate(async () => { await loadGameState(); await new Promise(r => setTimeout(r, 400)); });
  const rollBtn = await B.evaluate(() => { const b = document.getElementById('btn-roll-initiative'); return b ? (b.hidden ? 'hidden' : b.disabled ? 'disabled' : 'enabled') : 'none'; });
  check('guest roll button enabled (seats 1 & 2 may roll)', rollBtn === 'enabled', rollBtn);
  await B.evaluate(() => document.getElementById('btn-roll-initiative').click());
  await sleep(2500);
  const init = await A.evaluate(async () => {
    const { data } = await db.from('btech_games').select('current_phase,state').eq('id', currentGameId).single();
    const st = typeof data.state === 'string' ? JSON.parse(data.state) : data.state;
    return { phase: data.current_phase, n: (st.initiative_order || []).length };
  });
  check('force initiative resolved (3 actors in order)', init.n === 3 || init.phase === 'movement', JSON.stringify(init));

  // ---------- full round driver ----------
  // Each page: whenever it is MY active turn, burn the phase actions with the
  // real RPCs; the host page additionally pumps the AI and calls advancePhase
  // when the phase sits stalled (last-actor case). Hard cap keeps a stall
  // from hanging the run; stalls are reported with the state at stall time.
  async function pageStep(page, isHost) {
    return page.evaluate(async isHostPage => {
      if (!currentGameState || currentGameState.match_result) return 'skip';
      const snap = () => `${currentGameState.phase}/act=${getActivePlayerSeat()}`;
      const activeEntry = getActivePlayerRecord();
      // last-actor hand-over: if all remaining units are nobody's turn, host nudges
      if (!isMyActiveTurn() && !(isHostPage && activeEntry?.is_ai)) {
        if (['movement', 'reaction', 'weapon_attack', 'physical_attack', 'heat'].includes(currentGameState.phase)
            && isHostPage && !activeEntry?.is_ai && activePlayerPhaseComplete(currentGameState.phase)) {
          await advancePhase(); return 'advance:' + snap();
        }
        return 'wait:' + snap();
      }
      const mine = mechInstances.filter(m => m.owner === mySeatNumber && !m.destroyed);
      const ph = currentGameState.phase;
      if (ph === 'movement' && !isMyActiveTurn()) return 'wait-move:' + snap();
      if (ph === 'movement') {
        const todo = mine.filter(m => !m.hasMoved);
        if (!todo.length) { await advancePhase(); return 'advance:' + snap(); }
        const m = todo[0];
        const { error } = await db.rpc('submit_battlemech_movement', { p_game_id: currentGameId, p_instance_id: m.instanceId, p_mode: 'stand', p_path: [] });
        await loadGameState();
        return error ? 'MVERR:' + error.message.slice(0, 60) : 'moved:' + m.instanceId;
      }
      if (ph === 'reaction') {
        const todo = mine.filter(m => !m.hasReacted);
        if (!todo.length) { await advancePhase(); return 'advance:' + snap(); }
        const m = todo[0];
        const { error } = await db.rpc('submit_torso_twist_reaction', { p_game_id: currentGameId, p_instance_id: m.instanceId, p_torso_facing: m.facing });
        await loadGameState();
        return error ? 'REACTERR:' + error.message.slice(0, 60) : 'reacted:' + m.instanceId;
      }
      if (ph === 'weapon_attack') {
        const todo = mine.filter(m => !m.hasFired && m.weaponPhaseStart);
        if (!todo.length) {
          // Nothing to declare: either everyone acted, or my unit has no
          // weapon activation this phase (heat shutdown etc). The old
          // `!todo.length || !todo.length` typo fell through to
          // todo[0].instanceId === undefined here — the R5 crash, FB run
          // 2026-12-04. Once every surviving unit has acted or has no
          // activation, the host nudges the phase on.
          const idle = mechInstances.filter(m => !m.destroyed && m.owner !== null).every(m => m.hasFired || !m.weaponPhaseStart);
          if (idle && isHostPage) { await advancePhase(); return 'advance:' + snap(); }
          return 'wait-fire:' + snap();
        }
        const t = todo[0];
        const { error } = await db.rpc('submit_multi_target_weapon_declaration', { p_game_id: currentGameId, p_attacker_instance_id: t.instanceId, p_target_allocations: [] });
        await loadGameState();
        return error ? 'FIREERR:' + error.message.slice(0, 60) : 'fired(pass):' + t.instanceId;
      }
      if (ph === 'physical_attack' || ph === 'heat') {
        if (activePlayerPhaseComplete(ph)) {
          if (isMyActiveTurn() || isHostPage) { await advancePhase(); return 'advance:' + snap(); }
        }
        return 'wait-phys/heat:' + snap();
      }
      return 'idle:' + snap();
    }, isHost);
  }

  // Ownership probe v5: server integrity must be probed against the live
  // tracker, not B's lagged view (v4 never saw a window because the whole
  // movement phase elapsed between B's fresh reads). Fire a direct guest
  // RPC CONCURRENT with the host page's own move step — distinct pages may
  // race; only same-page actions serialize. The attempt lands during a
  // host-side activation; any server rejection proves the integrity check,
  // and an ACCEPTED result fails the check loudly.
  const foreignMoveAttempt = (page) => page.evaluate(async () => {
    await loadGameState();
    if (!currentGameState || currentGameState.phase !== 'movement') return null;
    const foreign = mechInstances.find(m => m.owner === 1 && !m.destroyed);  // the human MATE's unit, never an AI unit
    if (!foreign) return null;
    const { error } = await db.rpc('submit_battlemech_movement', { p_game_id: currentGameId, p_instance_id: foreign.instanceId, p_mode: 'stand', p_path: [] });
    return `${foreign.instanceId} (act seat ${getActivePlayerSeat()}) → ${error ? 'REJECTED: ' + error.message.slice(0, 70) : 'ACCEPTED (!)'}`;
  });
  let ownershipProbe = null;
  let probeTries = 0;
  let stall = 0, steps = 0, lastState = null;
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline && stall < 25) {
    let rA;
    if (!ownershipProbe && probeTries < 4) {
      probeTries++;
      const [stepA, probeResult] = await Promise.all([pageStep(A, true), foreignMoveAttempt(B)]);
      rA = stepA;
      if (probeResult) { ownershipProbe = probeResult; log(`  ownership probe: ${probeResult}`); }
    } else {
      rA = await pageStep(A, true);
    }
    const rB = await pageStep(B, false);
    const st = await A.evaluate(() => currentGameState ? `${currentGameState.round}|${currentGameState.phase}|${getActivePlayerSeat()}` : 'none');
    if (st === lastState) stall++; else { stall = 0; lastState = st; }
    steps++;
    if (steps <= 24 || steps % 10 === 0) log(`  [${steps}] A:${rA} B:${rB} now=${st}`);
    if (st.startsWith('2|') || st.includes('|end|') || st.includes('|physical_attack|') || st.includes('|heat|')) break;
    await sleep(450);
  }
  // Q1 fix (BT-FZQ5/BT-Z4MH round-1 stall): the driver above only WAITED in
  // physical/heat — it never sent the per-side declarations (even passes) the
  // server waits for, so both pages idled in 'wait' until the round timed out.
  // Hand those phases to step0-common drivePhase: the shipped paths the step0
  // rigs pass with (physicalActionEvaluate = punch/kick or the SQL-157
  // no_physical pass; per-iteration loadGameState + advance-button pump; and
  // the skip_empty_physical_phase / reload-rejoin / AI-pass stall ladder).
  for (const [tag, p] of [['A', A], ['B', B]]) {
    const ui = await p.evaluate(() => ({
      phase: currentGameState?.phase, activeSeat: getActivePlayerSeat(), mine: isMyActiveTurn(),
      own: (mechInstances || []).filter(m => m.owner === mySeatNumber && !m.destroyed && !m.hasPhysicalAttacked).length,
      panel: (document.getElementById('movement-panel')?.innerHTML || '').slice(0, 300)
    }));
    log(`  handoff UI ${tag}: ` + JSON.stringify(ui));
  }
  let phys = { finished: false, actions: [], stall: null };
  try {
    phys = await drivePhase([A, B], 'physical_attack', physicalActionEvaluate(), { timeoutMs: 150000 });
  } catch (e) { log('  phys drive threw: ' + String(e && e.message).slice(0, 140)); }
  log('  phys drives: ' + JSON.stringify(phys.actions).slice(0, 900));
  if (phys.stall) log('  physical stall recovery: ' + JSON.stringify(phys.stall.recovery).slice(0, 700) + ' advanced=' + phys.stall.advanced);
  if (!phys.finished) {
    try {
      const heat = await drivePhase([A, B], 'heat', async () => { await confirmHeatManagement(); return { acted: true }; }, { timeoutMs: 90000 });
      log('  heat drives: ' + JSON.stringify(heat.actions).slice(0, 900));
    } catch (e) { log('  heat drive threw: ' + String(e && e.message).slice(0, 140)); }
  }
  const endState = await A.evaluate(async () => {
    const { data } = await db.from('btech_games').select('current_round,current_phase,active_player_id,state').eq('id', currentGameId).single();
    const st = typeof data.state === 'string' ? JSON.parse(data.state) : data.state;
    return { round: data.current_round, phase: data.current_phase, tracker: st.phase_activation || null, moved: (st.mech_instances || []).filter(m => !m.destroyed).every(m => m.hasMoved), fired: (st.mech_instances || []).filter(m => !m.destroyed).every(m => m.hasFired) };
  });
  // Round-complete means the SERVER left physical/heat — either round 2
  // started or the battle legitimately ended inside round 1 (units can die;
  // last run ended in R1). A stalled physical/heat phase still fails.
  check('round 1 phases completed (round 2 or match end)', endState.round === 2 || endState.phase === 'end' || endState.phase === 'after-action', JSON.stringify(endState));
  check('2. ownership: acting on a mate\u2019s unit rejected', Boolean(ownershipProbe) && /REJECTED/.test(ownershipProbe), ownershipProbe || 'probe never ran');

  // ---------- 4. mid-match rejoin ----------
  await ctxB.close();
  const ctxB2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const B2 = await ctxB2.newPage();
  attachErrs(B2, errB, 'B2:');
  await signIn(B2, 'tester2', '123456');
  await B2.fill('#join-code', gameCode);
  await B2.evaluate(() => handleJoinGame());
  await sleep(8000);
  const rejoin = await B2.evaluate(() => ({ scr: [...document.querySelectorAll('.screen')].find(s => s.classList.contains('active'))?.id, seat: mySeatNumber }));
  check('4. mid-match rejoin lands back in live game', rejoin.scr === 'game-screen' && rejoin.seat === 2, JSON.stringify(rejoin));

  // (4c observer probe tried 4 Dec and deleted same day: join-game.js
  // deliberately refuses mid-match joins for seatless accounts, so an idle
  // spectator page cannot enter a live match by design. Passive-display
  // coverage = the B2 rejoin audit, which runs every full-battle soak.)

  // Detector self-test (COOP_FORCE_WEDGE=1): force heat resolutions from
  // round 2 on to fail, so a KNOWN wedge must occur. Proof that the 5d
  // tripwire can fire; without this, green 5d lines are unproven.
  if (process.env.COOP_FORCE_WEDGE) {
    await A.evaluate(() => {
      const orig = resolveAIHeatManagement;
      window.__wf = 0;
      resolveAIHeatManagement = async (...a) => {
        const st = (typeof currentGameState !== 'undefined' && currentGameState) || null;
        if (st && st.round >= 2 && st.phase === 'heat' && window.__wf < 2) { window.__wf++; throw new Error('forced test failure (wedge fixture)'); }
        return orig(...a);
      };
    });
    log('  wedge fixture armed: first 2 R2+ heat resolutions throw');
  }

  // ---------- 4b. full-battle drive (EXPERIMENTAL, opt-in) ----------
  // The plain pageStep loop wedged once the product's mid-battle "AI
  // activation paused" fired (FB run 3 Dec: R4 movement, 120s dead wait).
  // Mirror the vs-AI rig instead: drivePhase per phase with the shipped
  // evaluators, which carries the skip_empty/reload-rejoin/AI-pass stall
  // ladder. 3 stuck attempts on the same round|phase = give up honestly.
  const heatEval = async () => { await confirmHeatManagement(); return { acted: true }; };
  const phaseFactory = { movement: approachEvaluate, reaction: reactionActionEvaluate, weapon_attack: weaponActionEvaluate, physical_attack: physicalActionEvaluate, heat: () => heatEval };
  let pumpStuck = 0, pumpLast = null, pumpSteps = 0;
  const pumpDeadline = Date.now() + (process.env.COOP_PUMP_MS ? Number(process.env.COOP_PUMP_MS) : 420000);
  while (process.env.COOP_FULL_BATTLE && pumpSteps++ < 600 && pumpStuck < 4 && Date.now() < pumpDeadline) {
    if (A.isClosed() || B2.isClosed()) { log('  pump: a page closed — bailing honestly'); break; }
    const ph = await A.evaluate(() => currentGameState && currentGameState.phase);
    if (!ph || ph === 'end' || ph === 'after-action') break;
    if (ph === 'initiative') {
      try { await rollInitiativeFor([A, B2], i => `pump${i}`); } catch (e) {
        // A stalled mid-round initiative is a dead game for real humans (no
        // button appears to roll). Dump WHO the server is waiting for before
        // bailing — without this the 60s black hole proves nothing.
        const idbg = await A.evaluate(() => ({
          round: currentGameState?.round, pending: currentGameState?.initiative_pending,
          rolls: currentGameState?.initiative_rolls, attempts: currentGameState?.initiative_attempts,
          active: currentGameState?.active_player_id,
          btnA: (() => { const b = document.getElementById('btn-roll-initiative'); return b ? (b.hidden ? 'hidden' : b.disabled ? 'disabled' : 'enabled') : 'none'; })()
        })).catch(() => null);
        log(`  initiative stall: ${e.message} :: ${JSON.stringify(idbg)}`);
        pumpStuck = 99; break;
      }
      continue;
    }
    if (phaseFactory[ph]) {
      const rtag = await A.evaluate(() => `R${currentGameState.round} ${currentGameState.phase}`);
      try { await drivePhase([A, B2], ph, phaseFactory[ph](), { timeoutMs: 110000 }); } catch (e) { log(`  ${rtag} drive threw: ${String(e && e.message).slice(0, 120)}`); }
      if (ph === 'movement' || ph === 'physical_attack') {
        // Melee-encounter trace: minimum enemy distance per live mech after
        // the phase. If dist 1 never appears, the soak NEVER exercises
        // physical attacks and 5a/5b pass vacuously (issue #28 untested).
        const dd = await A.evaluate(() => {
          const D = (a, b) => {
            const aq = a.col - (a.row - (a.row & 1)) / 2, arx = a.row, bq = b.col - (b.row - (b.row & 1)) / 2, brx = b.row;
            return Math.max(Math.abs(aq - bq), Math.abs(arx - brx), Math.abs((-a.col + (a.row - (a.row & 1)) / 2 - a.row) - (-b.col + (b.row - (b.row & 1)) / 2 - b.row)));
          };
          const live = (mechInstances || []).filter(m => !m.destroyed);
          return live.map(m => `${m.instanceId}@${m.col},${m.row} s${m.owner} minD=${(() => { const ds = live.filter(o => o.owner !== m.owner && !o.destroyed).map(o => D(m, o)); return ds.length ? Math.min(...ds) : 'x'; })()}${m.hasPhysicalAttacked ? ' ATT' : ''}`).join(' | ');
        }).catch(e => 'ERR ' + String(e && e.message).slice(0, 60));
        log(`  [dists ${rtag}] ${dd}`);
      }
      if (pumpSteps % 5 === 0) log(`  [pump ${pumpSteps}] ${rtag} stuck=${pumpStuck}`);
    } else { await sleep(1500); }
    const now = await A.evaluate(() => currentGameState && `${currentGameState.round}|${currentGameState.phase}`);
    if (now === pumpLast) {
      pumpStuck++;
      if (pumpStuck === 3) {
        // Dead-table snapshot: the R4 FB14 wedge was two sources of truth
        // disagreeing (btech_games columns vs state.phase_activation). One
        // line here names which side each page believed.
        const snap = await A.evaluate(async () => {
          const { data } = await db.from('btech_games').select('current_phase,active_player_id,status').eq('id', currentGameId).single();
          return { cols: data, tracker: (typeof currentGameState !== 'undefined' && currentGameState) ? currentGameState.phase_activation : null,
            myTurn: (typeof isMyActiveTurn === 'function') ? isMyActiveTurn() : null };
        }).catch(e => 'ERR ' + String(e && e.message).slice(0, 60));
        log(`  STALL-SNAP stuck=3 at ${now}: ${JSON.stringify(snap).slice(0, 320)}`);
      }
    } else { pumpStuck = 0; pumpLast = now; }
  }
  log(`  battle pump: ${pumpSteps} steps, ended at ${await A.evaluate(() => currentGameState && `${currentGameState.round}|${currentGameState.phase}`)} result=${await A.evaluate(() => JSON.stringify((currentGameState && currentGameState.match_result) || 'none'))}`);
  // Wedge tripwire: with the retry fix, a park ('paused after a failed
  // action') means the AI activation wedged AND stayed wedged — a dead
  // table for real humans. Fail loudly wherever it happens, per page.
  {
    const marks = ['paused after a failed action', 'plan abandoned', 'turn aborted'];
    for (const [tag, pg] of [['host', A], ['guest-rejoin', B2]]) {
      const hits = await pg.evaluate(mm => {
        const tail = (typeof gameLog !== 'undefined' && Array.isArray(gameLog) ? gameLog.slice(-140) : [])
          .map(l => JSON.stringify(l));
        return mm.filter(m => tail.some(l => l.includes(m))).join(' | ');
      }, marks).catch(() => '');
      if (hits) {
        // Dead-table evidence, captured whenever a wedge marker shows —
        // FB14/16/17 proved stalls are intermittent, so any wedge run must
        // self-report who the server was waiting on, not just that it died.
        const snap = await pg.evaluate(async () => {
          const { data } = await db.from('btech_games').select('current_phase,active_player_id,status').eq('id', currentGameId).single();
          return { cols: data, turn: (typeof isMyActiveTurn === 'function') ? isMyActiveTurn() : null };
        }).catch(() => null);
        log(`  WEDGE-SNAP (${tag}): ${JSON.stringify(snap).slice(0, 300)}`);
      }
      check(`5d. no wedge markers (${tag})`, !hits, hits.slice(0, 460));
    }
  }
  if (process.env.COOP_FULL_BATTLE) {
    const dbg = await A.evaluate(async () => {
      const { data } = await db.from('btech_games').select('state').eq('id', currentGameId).single();
      const st = typeof data.state === 'string' ? JSON.parse(data.state) : data.state;
      const logs = st.phase_log || st.event_log || st.log || [];
      // phase_activation is NOT an array server-side — cap shape, don't assume it.
      const pa = st.phase_activation;
      const shrunk = v => JSON.parse(JSON.stringify(v, (k, x) => typeof x === 'string' && x.length > 60 ? x.slice(0, 60) : x));
      return { keys: Object.keys(st), phase: st.phase, round: st.round, active: st.active_player_id,
        paType: Array.isArray(pa) ? 'array' : (pa && typeof pa), pa: shrunk(pa ?? null),
        lastLogs: shrunk(logs.slice(-30)) };
    });
    log('  AIdbg: ' + JSON.stringify(dbg).slice(0, 1800));
  }

  // ---------- 5. issue #28 class: physical-attack contract audit ----------
  // End-of-battle ledger truth from BOTH pilot pages. Stranded rows = the
  // FFEBQ/MZHP wedge class; invisible rows = the display class — and B2 is
  // the REJOINED page, so its gameLog comes from loadResolvedPhysicalEvents
  // on resume, the exact path that hid physical results while the engine
  // worked. Non-vacuous rule: a battle with zero physical exchanges proves
  // nothing about this class, so it must not read as coverage (C4 doctrine).
  await sleep(1200);
  const len = x => Array.isArray(x) ? x.length : (x ? 1 : 0);
  const audits = {};
  for (const [tag, pg] of [['host', A], ['guest-rejoin', B2]]) {
    const au = await auditPhysicalContract(pg).catch(e => ({ error: String(e && e.message || e) }));
    audits[tag] = au;
    if (!au || au.error) { check(`5. physical audit ran (${tag})`, false, (au && au.error) || 'no context'); continue; }
    const { stranded, realAttacks, invisible } = evaluatePhysicalContract(au);
    log(`  physical audit [${tag}]: real=${len(realAttacks)} stranded=${len(stranded)} invisible=${len(invisible)}`);
    check(`5a. no stranded physical rows (${tag})`, len(stranded) === 0, JSON.stringify(stranded).slice(0, 260));
    check(`5b. resolved physicals visible in gameLog (${tag})`, len(invisible) === 0, JSON.stringify(invisible).slice(0, 260));
    if (tag === 'host') check('5c. non-vacuous (strict only under COOP_FULL_BATTLE)', len(realAttacks) >= 1 || !process.env.COOP_FULL_BATTLE,
      len(realAttacks) ? '' : (process.env.COOP_FULL_BATTLE
        ? 'VACUOUS under COOP_FULL_BATTLE — full-battle drive produced no melee'
        : 'UNCOVERED — default R1-only path has no melee; run with COOP_FULL_BATTLE=1 for the strict probe'));
  }

  // cleanup: remove the fixture so we don't add to the stale-game pile
  if (!failures.length) {
    const del = await A.evaluate(async id => (await db.from('btech_games').delete().eq('id', id)).error?.message || null, gameId);
    check('fixture match deleted after passing', !del, del || gameCode);
  } else {
    log(`(fixture ${gameCode} retained for inspection)`);
  }
} catch (e) {
  failures.push('fatal: ' + e.message);
  log('FATAL:', e.message, '\n', e.stack?.slice(0, 400));
} finally {
  log(`\nBATTLE-C ${failures.length ? 'FAILED (' + failures.length + ')' : 'PASSED'}`);
  const errs = [...errA, ...errB];
  if (errs.length) log(`page/console errors: ${errs.length}\n${[...new Set(errs)].slice(0, 12).join('\n')}`);
  await browser.close();
  process.exit(failures.length ? 1 : 0);
}
