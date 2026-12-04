// ── TURN STRUCTURE & ALTERNATING ACTIVATIONS ─────────────
const PHASE_ORDER = ['initiative', 'movement', 'reaction', 'weapon_attack', 'physical_attack', 'heat', 'end'];
const PHASE_LABELS = {
  initiative: 'Initiative Roll',
  movement: 'Movement',
  reaction: 'Reaction',
  weapon_attack: 'Weapon Attack',
  physical_attack: 'Physical Attack',
  heat: 'Heat Management',
  end: 'End Turn'
};
const AUTO_ADVANCE_AI_STORAGE_KEY = 'btech-vtt-auto-advance-after-ai';
let autoAdvanceAfterAi = localStorage.getItem(AUTO_ADVANCE_AI_STORAGE_KEY) === 'true';
let autoAdvanceRetryTimer = null;
let scheduledAiTurnKey = null;
let failedAiTurnKey = null;
// Retries per activation key (see scheduleActiveAiTurn). Keyed so a new
// activation always starts with a full budget.
const aiActivationRetries = new Map();
let myInitiativePlayerId = null;
const roundOneAmmoChoices = {};
const roundOneAmmoPrompted = new Set();
let autoPassingIneligiblePhysicalAttacks = false;
const seenDetectionEvents = new Set();

let currentGameState = {
  round: 1,
  phase: 'initiative',
  active_player_id: null,
  initiative_winner: null,
  initiative_order: [],
  initiative_rolls: [],
  initiative_round: null, // which round's initiative_order is currently valid for — gates phase advancement
  initiative_pending: [],
  phase_activation: null,
  match_result: null
};

// active_player_id is the btech_players.id for the active seat.
function getActivePlayerRecord() {
  return (currentGameState.initiative_order || []).find(
    p => p.player_id === currentGameState.active_player_id
  ) || null;
}

function getDatabaseActivePlayerId() {
  return currentGameState.active_player_id || null;
}

function makePhaseState() {
  return {
    initiative_order: currentGameState.initiative_order,
    initiative_rolls: currentGameState.initiative_rolls,
    initiative_round: currentGameState.initiative_round,
    initiative_winner: currentGameState.initiative_winner,
    phase_activation: currentGameState.phase_activation,
    match_result: currentGameState.match_result,
    active_player_player_id: currentGameState.active_player_id,
    mech_instances: mechInstances,
    ...(vsAiMode && typeof BT_AI_ENGINE_VERSION !== 'undefined' ? {
      ai_engine_version: BT_AI_ENGINE_VERSION,
      ai_decisions: typeof aiDecisionHistory !== 'undefined' ? aiDecisionHistory.slice(-50) : []
    } : {}),
    ...currentMatchConfig
  };
}

async function loadGameState() {
  if (!currentGameId) return;

  const { data: loadedGame } = await db
    .from('btech_games')
    .select('game_code, current_round, current_phase, active_player_id, initiative_winner, state, catalogue_version')
    .eq('id', currentGameId)
    .single();

  if (!loadedGame) return;
  await loadMatchCallsigns(currentGameId);

  const game = await repairLegacyMatchCatalogue(loadedGame);
  currentGameCode = game.game_code || currentGameCode;
  const gameCodeReadout = document.getElementById('game-code-readout');
  if (gameCodeReadout) {
    gameCodeReadout.textContent = currentGameCode ? `Game ${currentGameCode}` : '';
    gameCodeReadout.hidden = !currentGameCode;
  }

  if (game.catalogue_version) await loadUnitCatalogue(game.catalogue_version);

  let gameState = game.state ? (typeof game.state === 'string' ? JSON.parse(game.state) : game.state) : {};
  if (gameState.custom_scenario) registerCustomMapDefinition(gameState.custom_scenario);
  const scenarioRepair = await repairScenarioCatalogueUnitIds(game, gameState);
  gameState = scenarioRepair.state;
  // SQL 130 keeps unrevealed minefields outside shared match state. Fetch the
  // per-seat view before rendering the board or passing a state to the AI.
  const minefieldView = await db.rpc('get_match_minefield_view', { p_game_id:currentGameId });
  gameState.minefields = minefieldView.error ? [] : (minefieldView.data || []);
  if (scenarioRepair.repaired) await loadUnitCatalogue(scenarioRepair.game.catalogue_version, true);
  const unavailableCatalogueUnits = await verifyMatchCatalogueUnits(game.catalogue_version, gameState.mech_instances);
  if (unavailableCatalogueUnits.length) {
    const unavailableIds = new Set(unavailableCatalogueUnits);
    for (const mech of gameState.mech_instances || []) {
      if (unavailableIds.has(canonicalUnitId(mech.unitId))) mech.catalogueUnavailable = true;
    }
  }
  setActiveMap(gameState.map_id);
  setActiveTerrainState(gameState);
  currentMatchConfig = {
    ...(gameState.map_id ? { map_id: gameState.map_id } : {}),
    ...(gameState.dropship_tonnage ? { dropship_tonnage: gameState.dropship_tonnage } : {}),
    ...(gameState.rosters ? { rosters: gameState.rosters } : {}),
    ...(gameState.ruleset ? { ruleset: gameState.ruleset } : {}),
    ...(typeof gameState.vs_ai_mode === 'boolean' ? { vs_ai_mode: gameState.vs_ai_mode } : {}),
    ...(gameState.ai_difficulty ? { ai_difficulty: gameState.ai_difficulty } : {}),
    ...(gameState.ai_personality ? { ai_personality: gameState.ai_personality } : {}),
    ...(gameState.ai_seed ? { ai_seed: gameState.ai_seed } : {}),
    ...(gameState.career_context ? { career_context: gameState.career_context } : {}),
    ...(gameState.special_ammo_setup_v1 ? { special_ammo_setup_v1: true } : {}),
    ...(gameState.terrain_overrides ? { terrain_overrides: gameState.terrain_overrides } : {}),
    ...(gameState.elevation_overrides ? { elevation_overrides: gameState.elevation_overrides } : {}),
    ...(gameState.deployment_zones ? { deployment_zones: gameState.deployment_zones } : {}),
    // CRITICAL: keep deployment_positions in the rebuilt state. The ready gate
    // (handleReadyUp) and start gate (lobby deploymentsReady) compare it to
    // rosters; dropping it here left every rejoining guest permanently
    // "not ready" — "Place every BattleMech…" with a complete DB (issue #28).
    ...(gameState.deployment_positions ? { deployment_positions: gameState.deployment_positions } : {}),
    ...(gameState.custom_scenario ? { custom_scenario: gameState.custom_scenario } : {}),
    ...(gameState.building_cf ? { building_cf: gameState.building_cf } : {}),
    ...(gameState.generated_smoke_hexes ? { generated_smoke_hexes: gameState.generated_smoke_hexes } : {}),
    ...(gameState.terrain_advanced_after_round != null ? { terrain_advanced_after_round: gameState.terrain_advanced_after_round } : {}),
    ...(gameState.wind_direction != null ? { wind_direction: gameState.wind_direction } : {}),
    ...(gameState.terrain_events ? { terrain_events: gameState.terrain_events } : {}),
    minefields: gameState.minefields,
    ...(gameState.minefield_rules ? { minefield_rules: gameState.minefield_rules } : {}),
    ...(gameState.detection_events ? { detection_events: gameState.detection_events } : {}),
    ...(gameState.victory_mode ? { victory_mode: gameState.victory_mode } : {}),
    ...(gameState.objective_hexes ? { objective_hexes: gameState.objective_hexes } : {}),
    ...(gameState.objective_scores ? { objective_scores: gameState.objective_scores } : {}),
    ...(gameState.breakthrough_scored_units ? { breakthrough_scored_units: gameState.breakthrough_scored_units } : {}),
    ...(gameState.objectives_scored_after_round != null ? { objectives_scored_after_round: gameState.objectives_scored_after_round } : {}),
    ...(game.catalogue_version ? { catalogue_version: game.catalogue_version } : {})
  };
  refreshCurrentTeamModel(gameState);
  // Always derive this from the loaded game. Otherwise an AI game visited in
  // the same tab can leave AI-only controls visible in a human game created
  // before the flag existed in saved state.
  vsAiMode = gameState.vs_ai_mode === true;
  if (vsAiMode && typeof restoreAIDecisionHistory === 'function') restoreAIDecisionHistory(gameState.ai_decisions);
  if (!vsAiMode && currentUser?.id) {
    const { data: myPlayer } = await db.from('btech_players')
      .select('id').eq('game_id', currentGameId).eq('user_id', currentUser.id).eq('role', 'player').maybeSingle();
    myInitiativePlayerId = myPlayer?.id || null;
  }

  currentGameState = {
    skirmish_avatars: gameState.skirmish_avatars || {},
    round: game.current_round || 1,
    phase: game.current_phase || 'initiative',
    // The column is the single source of truth for turn ownership. Keep the
    // JSON copy only as backward-compatible recovery for older saved games.
    active_player_id: game.active_player_id || gameState.active_player_player_id || null,
    initiative_winner: game.initiative_winner,
    initiative_order: gameState.initiative_order || [],
    initiative_rolls: gameState.initiative_rolls || [],
    initiative_round: gameState.initiative_round ?? null,
    initiative_pending: gameState.initiative_pending || [],
    // Coop markers survive the rebuild so phases.js can branch on force-mode
    // initiative without reaching back into the raw snapshot.
    match_type: gameState.match_type || null,
    coop: gameState.coop ?? null,
    phase_activation: gameState.phase_activation || null,
    match_result: gameState.match_result || null
  };
  if (currentGameState.match_result && typeof loadSealedMatchReport === 'function') await loadSealedMatchReport();
  // A Physical Attack phase exists only when opposing 'Mechs are adjacent.
  // The server rechecks this for all games; this call merely requests the
  // safe automatic transition after the prior phase has completed.
  if (currentGameState.phase === 'physical_attack' && await skipEmptyPhysicalPhase()) {
    return loadGameState();
  }
  // Backward-compatible recovery for games created before the explicit
  // player-record active ID was added. Resolve the auth user ID to a player row.
  if (!currentGameState.active_player_id && game.active_player_id && currentGameId) {
    const { data: activePlayer } = await db.from('btech_players')
      .select('id,is_ai,user_id,seat_number')
      .eq('game_id', currentGameId)
      .eq('user_id', game.active_player_id)
      .maybeSingle();
    if (activePlayer) currentGameState.active_player_id = activePlayer.id;
  }

  mergeRemoteLog(gameState.log);
  for (const event of gameState.detection_events || []) {
    const key=`${game.current_round}:${JSON.stringify(event)}`;if(seenDetectionEvents.has(key))continue;seenDetectionEvents.add(key);
    if(event.type==='unit_revealed') logEvent(`${event.instance_id} was revealed (${event.reason}).`,'system');
    else if(event.type==='minefield_detected') logEvent(`Active Probe detected a minefield in ${event.hex} (rolled ${event.roll}).`,'system');
    else if(event.type==='minefield_triggered') logEvent(`${event.instance_id} triggered a ${event.mine_type} minefield in ${event.hex}: rolled ${event.roll} against ${event.target}, taking ${event.damage} damage.`,'combat');
  }
  await loadPersistentGameLog();
  if (gameLog.length === 0) logEvent(`Game loaded — Round ${currentGameState.round}, ${PHASE_LABELS[currentGameState.phase] || currentGameState.phase} phase.`, 'system');
  if (unavailableCatalogueUnits.length) logEvent(`Catalogue warning: ${unavailableCatalogueUnits.join(', ')} could not be loaded from this match's pinned release. Those units are shown but cannot be controlled.`, 'error');

  // If units have already been placed/moved (e.g. rejoining), use the saved positions
  // instead of the default setup positions initGame() placed.
  if (gameState.mech_instances && gameState.mech_instances.length > 0) {
    mechInstances = gameState.mech_instances;
    mechInstances.forEach(ensureMechCombatState);
    draw();
    renderRoster();
    renderDetail();
  }
  // A browser may have closed or refreshed after fatal fall damage was saved.
  // Re-run the authoritative end check on rejoin so an already-eliminated
  // force cannot remain in an active Movement phase.
  if (await recoverFatalMatchEndOnLoad()) return;
  // A unit with no legal physical target has no decision to make. Record its
  // pass within the current activation allowance and immediately refresh the
  // authoritative turn state, without making the player select every unit.
  if (currentGameState.phase === 'physical_attack' && isMyActiveTurn() &&
      await autoPassIneligiblePhysicalAttackers()) return loadGameState();
  await loadWeaponCombatEvents();
  await loadResolvedPhysicalEvents();

  const initBtn = document.getElementById('btn-roll-initiative');
  if (initBtn) initBtn.disabled = (currentGameState.initiative_round === currentGameState.round);

  updateGameHeader();
  renderInitiativeDisplay();
  renderMovementPanel();
  renderReactionPanel();
  renderWeaponAttackPanel();
  renderPhysicalAttackPanel();
  renderHeatPanel();
  renderEndPanel();
  updateAdvanceButtonState();
  scheduleActiveAiTurn();
}

async function recoverFatalMatchEndOnLoad() {
  if (currentGameState.match_result || !mechInstances.some(mech => mech.pilot?.consciousness === 'dead')) return null;
  return checkForMatchEnd();
}

let matchCallsignCache = {gameId:null,names:{},loadedAt:0};
async function loadMatchCallsigns(gameId) {
  if (!gameId || (matchCallsignCache.gameId === gameId && Date.now() - matchCallsignCache.loadedAt < 60000)) return;
  const {data,error} = await db.rpc('get_match_callsigns',{p_game_id:gameId});
  if (!error && data && currentGameId === gameId) matchCallsignCache = {gameId,names:data,loadedAt:Date.now()};
}
function matchCommanderLabel(seat) {
  const saved = matchCallsignCache.gameId === currentGameId ? matchCallsignCache.names[String(seat)] : null;
  if (saved) return saved;
  if (Number(seat) === Number(mySeatNumber)) {
    const metadata = currentUser?.user_metadata || {};
    return metadata.callsign || metadata.career_avatar?.callsign || metadata.username || 'You';
  }
  const name = currentGameState.skirmish_avatars?.[String(seat)]?.callsign;
  return name && !/^Skirmish Commander P\d+$/.test(name) ? name : 'Your opponent';
}
function updateGameHeader() {
  const statusEl = document.getElementById('status-readout');
  const guidanceEl = document.getElementById('turn-guidance');
  const concedeButton = document.getElementById('btn-concede-match');
  if (!statusEl) return;

  if (concedeButton) concedeButton.hidden = mySeatNumber == null || Boolean(currentGameState.match_result);

  statusEl.classList.remove('is-my-turn', 'team-p1', 'team-p2');
  guidanceEl?.classList.remove('is-my-turn');

  if (currentGameState.match_result) {
    const result = currentGameState.match_result;
    statusEl.textContent = result.winner_seat == null
      ? 'Match Complete — Draw'
      : `Match Complete — Player ${result.winner_seat} Wins`;
    if (guidanceEl) guidanceEl.textContent = 'The battle is over. Return to the Dropship to review the match.';
    updateInitiativeButtonState();
    return;
  }

  const phaseLabel = PHASE_LABELS[currentGameState.phase] || currentGameState.phase;
  statusEl.textContent = `Round ${currentGameState.round} — ${phaseLabel}`;
  if (currentMatchConfig.victory_mode && currentMatchConfig.victory_mode !== 'annihilation') {
    const scores = currentMatchConfig.objective_scores || { '1': 0, '2': 0 };
    const mode = victoryModeDetails(currentMatchConfig.victory_mode);
    statusEl.textContent += ` — ${mode.label} P1 ${scores['1'] || 0}/${mode.target} : P2 ${scores['2'] || 0}/${mode.target}`;
  }
  const phaseGuidance = {
    initiative: 'Roll 2D6 initiative when ready. Both players must roll before Movement begins.',
    movement: "Choose an eligible 'Mech and complete its movement activation.",
    reaction: "Choose each eligible 'Mech, then confirm its torso reaction.",
    weapon_attack: "Choose an eligible 'Mech, declare its target and weapons, then confirm — or choose No Fire.",
    physical_attack: 'Resolve any legal punches or kicks, or pass the remaining physical attacks.',
    heat: 'In Heat Management on the right: preview heat sinks, declare any shutdown override, then Resolve Remaining Heat Checks.',
    end: 'The host advances to the next round once all end-of-round work is complete.'
  };
  if (guidanceEl) guidanceEl.textContent = phaseGuidance[currentGameState.phase] || '';
  if (guidanceEl && currentMatchConfig.victory_mode && currentMatchConfig.victory_mode !== 'annihilation') {
    guidanceEl.textContent += ` ${victoryModeDetails(currentMatchConfig.victory_mode).guidance}`;
  }

  if (currentGameState.active_player_id) {
    const activePlayer = getActivePlayerRecord();
    const activeLabel = activePlayer?.is_ai
      ? 'AI'
      : matchCommanderLabel(activePlayer?.seat_number);
    if (isMyActiveTurn()) {
      statusEl.textContent += ` — ${matchCommanderLabel(mySeatNumber)} · YOUR TURN`;
      if (guidanceEl && currentGameState.phase === 'movement') {
        const count = currentActivationAllowance('movement');
        guidanceEl.textContent = `Move ${count} BattleMech${count === 1 ? '' : 's'} in this activation. Select a unit, choose movement, then Confirm Move.`;
      }
      if (guidanceEl && currentGameState.phase === 'movement' && mechInstances.some(m => m.owner === mySeatNumber && m.standFacingPending === currentGameState.round)) guidanceEl.textContent = 'Standing successful. Choose the BattleMech’s facing in the movement panel, then Confirm Facing.';
      statusEl.classList.add('is-my-turn', `team-p${mySeatNumber}`);
      guidanceEl?.classList.add('is-my-turn');
    } else {
      statusEl.textContent += ` — ${activeLabel}'s Turn`;
      if (guidanceEl) guidanceEl.textContent = `Waiting for ${activeLabel} to finish. ${phaseGuidance[currentGameState.phase] || ''}`;
    }
  } else if (currentGameState.phase === 'initiative') {
    const iHaveRolled = coopPhaseMode(currentGameState)
      ? forceRollSubmittedThisRound()
      : currentGameState.initiative_pending.some(roll =>
        (typeof roll === 'string' ? roll : roll.player_id) === myInitiativePlayerId
      );
    const canRoll = vsAiMode ? isHost : mySeatNumber != null && !iHaveRolled;
    if (canRoll && currentGameState.initiative_round !== currentGameState.round) {
      statusEl.textContent += ' — YOUR ROLL';
      statusEl.classList.add('is-my-turn', `team-p${mySeatNumber || 1}`);
      guidanceEl?.classList.add('is-my-turn');
    }
  }

  if (currentGameState.phase === 'initiative' && currentGameState.round === 1) {
    const pending = mechInstances.filter(m => m.owner === mySeatNumber).flatMap(m => (m.ammoBins || []).filter(ammoSetupRequiredForBin));
    if (pending.length && guidanceEl) guidanceEl.textContent = `${matchCommanderLabel(mySeatNumber)}: confirm ${pending.length} ammunition bin${pending.length === 1 ? '' : 's'} individually before rolling Initiative. Select each BattleMech to find its ammunition.`;
  }
  const autoControl = document.getElementById('auto-ai-phase-control');
  const autoCheckbox = document.getElementById('auto-ai-phase-checkbox');
  if (autoControl) {
    autoControl.hidden = !vsAiMode;
    autoControl.style.display = vsAiMode ? 'inline-flex' : 'none';
  }
  if (autoCheckbox) autoCheckbox.checked = autoAdvanceAfterAi;
  updateInitiativeButtonState();
}

let initiativeRollInFlight = false;

// Force-mode round 1+ tracking: the per-force roll resolves atomically on the
// server (no per-seat waiting window), so "already submitted" is simply "the
// round's initiative is no longer open". The unique (game, round, force_key)
// index blocks any second click server-side regardless.
function forceRollSubmittedThisRound() {
  return !currentGameState || currentGameState.phase !== 'initiative'
    || (currentGameState.initiative_round != null
        && currentGameState.initiative_round === currentGameState.round);
}

function updateInitiativeButtonState() {
  const initBtn = document.getElementById('btn-roll-initiative');
  if (!initBtn) return;
  // Initiative is the only phase where this control is relevant. Hiding it
  // outside that phase keeps the shared-game header focused on current play.
  initBtn.hidden = currentGameState.phase !== 'initiative';
  const alreadyRolled = currentGameState.initiative_round === currentGameState.round;
  const iHaveRolled = coopPhaseMode(currentGameState)
    ? forceRollSubmittedThisRound()
    : currentGameState.initiative_pending.some(roll =>
      (typeof roll === 'string' ? roll : roll.player_id) === myInitiativePlayerId
    );
  const canRoll = coopPhaseMode(currentGameState)
    // Coop: one roll per force. Only the FRIENDLY force (seats 1 & 2) ever
    // rolls from a client; its pilots declare their own ammo and either one
    // may roll for the team (issue #21 ruling). The enemy force is AI-held
    // in coop 1-a (server-generated roll) — if a human ever seats on team B,
    // no coop RPC is offered rather than letting a friendly-force roll land
    // in the enemy slot.
    ? ([1, 2].includes(mySeatNumber) || (vsAiMode && isHost))
      && currentGameState.phase === 'initiative' && !alreadyRolled && !currentGameState.match_result
    : vsAiMode
      ? isHost && currentGameState.phase === 'initiative' && !alreadyRolled && !currentGameState.match_result
      : mySeatNumber != null && currentGameState.phase === 'initiative' && !alreadyRolled && !iHaveRolled && !currentGameState.match_result;
  // The server does not permit either player to roll until both Round 1
  // loadouts are committed. Check the whole battlefield here as well, so the
  // button never encourages a roll the server must reject.
  const unconfiguredAmmo = currentGameState.round === 1
    ? mechInstances.filter(mech => (mech.ammoBins || []).some(bin => ammoSetupRequiredForBin(bin)))
    : [];
  const ownAmmoSetupPending = unconfiguredAmmo.some(mech => mech.owner === mySeatNumber);
  const ammoSetupPending = unconfiguredAmmo.length > 0;
  initBtn.disabled = initiativeRollInFlight || !!ammunitionBinSaveInFlight || !canRoll || ammoSetupPending;
  initBtn.setAttribute('aria-busy', String(initiativeRollInFlight));
  initBtn.textContent = initiativeRollInFlight ? 'Rolling Initiative…'
    : iHaveRolled && !alreadyRolled ? 'Rolled — waiting for opponent'
    : alreadyRolled ? 'Initiative resolved'
    : 'Roll Initiative (2D6)';
  initBtn.title = canRoll && !ammoSetupPending
    ? (vsAiMode ? 'Roll initiative for both sides.' : 'Roll your own 2D6 initiative.')
    : (ammoSetupPending
      ? (ownAmmoSetupPending ? 'Declare your specialised ammunition before Initiative.' : 'Waiting for the other player to declare their specialised ammunition.')
      : (alreadyRolled ? 'Initiative has already been resolved this round.' : 'Waiting for the other player to roll initiative.'));
}

function setAutoAdvanceAfterAi(enabled) {
  autoAdvanceAfterAi = !!enabled;
  autoAdvancePausedKey = null;
  localStorage.setItem(AUTO_ADVANCE_AI_STORAGE_KEY, String(autoAdvanceAfterAi));
  updateGameHeader();
  logEvent(`Auto-next phase ${autoAdvanceAfterAi ? 'enabled' : 'disabled'}.`, 'system');
  scheduleAiMatchAutoAdvance();
}

let autoAdvanceInProgress = false;
let autoAdvancePausedKey = null;
function autoAdvanceStepKey() {
  return `${currentGameId}:${currentGameState.round}:${currentGameState.phase}:${currentGameState.active_player_id}`;
}
function canAutoAdvanceAiMatch() {
  if (!currentGameId || !vsAiMode || !isHost || !autoAdvanceAfterAi || autoAdvanceInProgress || aiTurnInProgress || currentGameState.match_result) return false;
  const check = canAdvancePhase();
  // A physical-attack skip warning is not permission to discard a choice.
  return check.ok && !check.warning && autoAdvancePausedKey !== autoAdvanceStepKey();
}
function scheduleAiMatchAutoAdvance() {
  clearTimeout(autoAdvanceRetryTimer);
  if (!canAutoAdvanceAiMatch()) return;
  const key = autoAdvanceStepKey();
  autoAdvanceRetryTimer = setTimeout(() => autoAdvanceAfterAiTurn(key), 150);
}
async function autoAdvanceAfterAiTurn(expectedKey = autoAdvanceStepKey()) {
  if (!canAutoAdvanceAiMatch() || expectedKey !== autoAdvanceStepKey()) return;
  autoAdvanceInProgress = true;
  try {
    // Let queued state writes finish and discard callbacks for earlier steps.
    await gameStateWriteQueue;
    if (!vsAiMode || !autoAdvanceAfterAi || aiTurnInProgress || currentGameState.match_result || expectedKey !== autoAdvanceStepKey()) return;
    const check = canAdvancePhase();
    if (!check.ok || check.warning) return;
    await advancePhase();
    if (expectedKey === autoAdvanceStepKey()) autoAdvancePausedKey = expectedKey;
  } catch (error) {
    autoAdvancePausedKey = expectedKey;
    logEvent(`Auto-next paused: ${error.message || error}`, 'error');
  } finally {
    autoAdvanceInProgress = false;
    updateAdvanceButtonState();
  }
}

function scheduleActiveAiTurn() {
  const activeEntry = getActivePlayerRecord();
  const aiPhase = ['movement', 'reaction', 'weapon_attack', 'physical_attack', 'heat'].includes(currentGameState.phase);
  // One AI executor per match: the host page only. Every open page used to
  // run every AI plan locally (vsAiMode is re-derived true for guests), so
  // the two pages raced the same activation; the late submission 400'd and
  // latched the activation — issue #28's frozen physical phase. Guests mirror
  // server state for display; the host's submissions broadcast to them.
  // shortcut: with the host page closed mid-match, AI turns idle (they only
  // lapsed anyway before); revisit if hostless play becomes a real scenario.
  if (!vsAiMode || !isHost || !activeEntry?.is_ai || !aiPhase) return;

  const turnKey = `${currentGameId}:${currentGameState.round}:${currentGameState.phase}:${currentGameState.active_player_id}`;
  if (failedAiTurnKey && failedAiTurnKey !== turnKey) failedAiTurnKey = null;
  if (failedAiTurnKey === turnKey) return;
  if (scheduledAiTurnKey === turnKey || aiTurnInProgress) return;
  scheduledAiTurnKey = turnKey;
  setTimeout(async () => {
    if (scheduledAiTurnKey === turnKey) scheduledAiTurnKey = null;
    // Ignore an outdated callback if the human has received the turn while
    // the short AI-start delay was pending.
    if (currentGameState.active_player_id !== activeEntry.player_id || !getActivePlayerRecord()?.is_ai) return;
    const aiCompleted = await aiTurnHandler();
    updateAdvanceButtonState();
    if (aiCompleted) await autoAdvanceAfterAiTurn();
    else {
      // A parked activation has NO server-side escape: nothing else ever
      // submits for that unit, so the table sits dead until someone
      // reloads. The failures that land here are mirror/window races
      // (wake 500ms into an activation the fast table already moved on
      // from), and aiTurnHandler re-reads server truth first — so a
      // bounded retry on a fresh mirror recovers those. After the cap we
      // park as before; escaping a genuinely wedged activation needs
      // server-side activation-pass support (SQL follow-up, issue #28).
      const n = (aiActivationRetries.get(turnKey) || 0) + 1;
      aiActivationRetries.set(turnKey, n);
      if (n <= 2) setTimeout(() => scheduleActiveAiTurn(), 750);
      else {
        failedAiTurnKey = turnKey;
        logEvent('AI activation paused after a failed action. It will not retry until the match state changes or the game is reloaded.', 'error');
      }
    }
  }, 500);
}

function renderInitiativeDisplay() {
  // Find or create initiative display area
  let initDisplay = document.getElementById('initiative-display');
  if (!initDisplay) {
    const header = document.getElementById('header');
    initDisplay = document.createElement('div');
    initDisplay.id = 'initiative-display';
    initDisplay.style.cssText = 'font-size:11px;color:#888;font-family:var(--mono);margin-top:4px;text-align:center;';
    header.appendChild(initDisplay);
  }

  const allUnloadedSpecialBins = currentGameState.round === 1 && currentGameState.phase === 'initiative'
    ? mechInstances.flatMap(mech => (mech.ammoBins || []).filter(bin => ammoSetupRequiredForBin(bin)).map(bin => ({ mech, bin })))
    : [];
  const ownUnloadedSpecialBins = allUnloadedSpecialBins.filter(({ mech }) => mech.owner === mySeatNumber);
  if (ownUnloadedSpecialBins.length) {
    initDisplay.textContent = 'Ammunition selection required — select each highlighted BattleMech to configure its bins.';
    logRoundOneAmmoPrompt(ownUnloadedSpecialBins, true);
    return;
  }
  if (allUnloadedSpecialBins.length) {
    initDisplay.textContent = 'Waiting for the other player to declare Round 1 ammunition.';
    logRoundOneAmmoPrompt(allUnloadedSpecialBins, false);
    return;
  }
  if (currentGameState.initiative_order.length === 0) {
    initDisplay.textContent = 'Roll Initiative to begin!';
    return;
  }

  // Show each player's 2D6 roll and who goes first/second
  const orderText = currentGameState.initiative_order.map((p, idx) => {
    const roll = currentGameState.initiative_rolls.find(r => r.player_id === p.player_id);
    const rollVal = roll ? (roll.die_a != null && roll.die_b != null ? `${roll.die_a} + ${roll.die_b} = ${roll.roll}` : roll.roll) : '?';
    const ordinal = idx === 0 ? '1st' : idx === 1 ? '2nd' : `${idx + 1}th`;
    const label = p.is_ai ? 'AI' : matchCommanderLabel(p.seat_number);
    return `${label}: ${rollVal} (${ordinal})`;
  }).join(' | ');

  // BattleTech convention: highest goes second, so lowest goes first
  const firstPlayer = currentGameState.initiative_order[0];
  const firstLabel = firstPlayer?.is_ai ? 'AI' : matchCommanderLabel(firstPlayer?.seat_number);
  initDisplay.textContent = `Initiative: ${firstLabel} goes first | ${orderText}`;
}

function logRoundOneAmmoPrompt(unloadedBins, isOwner) {
  const key = `${currentGameId || 'local'}:${currentGameState.round}:${mySeatNumber || 'spectator'}:${isOwner ? 'owner' : 'waiting'}`;
  if (roundOneAmmoPrompted.has(key)) return;
  roundOneAmmoPrompted.add(key);
  if (isOwner) {
    const units = [...new Set(unloadedBins.map(({ mech }) => mechLabel(mech)))].join(', ');
    logEvent(`Action required: choose ammunition in the Ammunition section for ${units}, then confirm the loadout before Initiative.`, 'system');
  } else {
    logEvent('Initiative is waiting for the other player to declare their ammunition loadout.', 'system');
  }
}

function specialAmmoLoadTypes(bin) {
  if (!bin) return [];
  if (bin.type === 'lb10x') return ['slug', 'cluster'];
  if (['srm2', 'srm4', 'srm6'].includes(bin.type)) return ['standard', 'inferno', 'fragmentation'];
  if (['ac2', 'ac5', 'ac10', 'ac20'].includes(bin.type)) return ['standard', 'precision', 'armor_piercing', 'flechette'];
  if (['lrm5', 'lrm10', 'lrm15', 'lrm20'].includes(bin.type)) return ['standard', 'semi_guided', 'fragmentation'];
  if (/^atm(3|6|9|12)$/.test(bin.type)) return ['standard', 'er', 'he'];
  if (/^mml(3|5|7|9)$/.test(bin.type)) return ['lrm', 'srm'];
  return [];
}

function ammoSetupRequiredForBin(bin) {
  return !bin?.loadType && (bin?.type === 'lb10x' || (currentMatchConfig.special_ammo_setup_v1 && specialAmmoLoadTypes(bin).length > 1));
}

function setRoundOneAmmoChoice(key, loadType) {
  if (['slug', 'cluster', 'standard', 'inferno', 'precision', 'semi_guided', 'armor_piercing', 'flechette', 'fragmentation', 'lrm', 'srm', 'er', 'he'].includes(loadType)) {
    roundOneAmmoChoices[key] = loadType;
    renderDetail();
  }
}

let ammunitionBinSaveInFlight = null;

async function submitRoundOneAmmoLoadout(binKey) {
  if (!binKey || ammunitionBinSaveInFlight || currentGameState.round !== 1 || currentGameState.phase !== 'initiative') return;
  const pendingEntries = mechInstances.flatMap(mech => mech.owner === mySeatNumber
    ? (mech.ammoBins || []).filter(bin => ammoSetupRequiredForBin(bin)).map(bin => [
      `${mech.instanceId}:${bin.id}`, roundOneAmmoChoices[`${mech.instanceId}:${bin.id}`] || specialAmmoLoadTypes(bin)[0]
    ]) : []);
  const entries = pendingEntries.filter(([key]) => key === binKey);
  if (entries.length !== 1) return;
  ammunitionBinSaveInFlight = binKey;
  renderDetail();
  updateInitiativeButtonState();
  try {
    const [key, loadType] = entries[0];
    const { error } = await db.rpc('confirm_round_one_ammunition_bin', {
      p_game_id: currentGameId, p_bin_key: key, p_load_type: loadType
    });
    if (error) {
      logEvent(`Could not save ammunition: ${error.message}`, 'error');
      await loadGameState();
      return;
    }
    logEvent(`Ammunition bin ${binKey} confirmed. Other bins must be confirmed separately.`, 'system');
    await loadGameState();
  } catch (error) {
    logEvent(`Could not save ammunition: ${error.message}`, 'error');
  } finally {
    ammunitionBinSaveInFlight = null;
    renderDetail();
    updateInitiativeButtonState();
  }
}

// Roll initiative for ALL players (human + AI) using 2D6
// BattleTech convention: highest roll goes SECOND
async function rollInitiative() {
  if (initiativeRollInFlight || !currentGameId || currentGameState.phase !== 'initiative') return;
  updateInitiativeButtonState();
  if (document.getElementById('btn-roll-initiative')?.disabled) return;
  initiativeRollInFlight = true;
  updateInitiativeButtonState();
  try {
    await submitInitiativeRoll();
  } finally {
    initiativeRollInFlight = false;
    updateGameHeader();
  }
}

// Coop detection is duplicated from lobby.js ON PURPOSE: a classic <script>
// top-level function is a window property and phases.js runs before
// network/*.js loads, so `typeof isCoopSkirmish` would permanently misreport
// false here. Match_type is the marker on the rebuilt snapshot; the coop
// object is the legacy marker kept for older games.
function coopPhaseMode(state) {
  return state?.match_type === 'coop_skirmish' || state?.coop === true
    || (state?.coop && typeof state.coop === 'object');
}

async function submitInitiativeRoll() {
  if (!currentGameId || currentGameState.match_result) return;

  // Coop (issue #21 ruling): initiative is ONE roll per force. Either pilot
  // may roll for the friendly force; the server generates the enemy force
  // roll authoritatively, so no client ever sees it early. Ties clear and
  // re-roll, gated per attempt (initiative_attempts) server-side.
  // NOTE: coop shells carry vs_ai_mode=true (the seat-3 AI), so the old
  // `vsAiMode ? isHost` shape made seat 2 fall through to `if (!isHost)
  // return` — a silently dead roll button that contradicts the either-pilot
  // ruling. Friendly-force seats 1 & 2 may roll; guard matches the
  // button-enable rule in updateInitiativeButtonState.
  if (coopPhaseMode(currentGameState)
      && ([1, 2].includes(mySeatNumber) || (vsAiMode && isHost))) {
    try {
      initiativeRollInFlight = true;
      updateInitiativeButtonState();
      const dice = roll2d6Detailed();
      const { data, error } = await db.rpc('submit_coop_initiative_roll', {
        p_game_id: currentGameId,
        p_die_a: dice.dieA,
        p_die_b: dice.dieB
      });
      // A scalar RPC returns the function payload directly; a composite RPC
      // returns one row object. Accept either shape.
      const result = { ...(data && typeof data === 'object' ? data : {}) };
      if (error) {
        logEvent(`Failed to submit initiative: ${error.message}`, 'error');
      } else if (result.status === 'tie') {
        logEvent(`Initiative tie — ${result.summary || 'both forces rolled the same total'}. Both forces re-roll.`, 'roll');
      } else if (result.status === 'resolved') {
        logEvent(`Initiative resolved — ${result.summary}`, 'roll');
      } else {
        logEvent('Initiative rolled for the friendly force.', 'roll');
      }
    } finally {
      // A rejected RPC (or a thrown fetch) must not strand the client with
      // the roll stuck in-flight and a stale local snapshot; clear the flag
      // and resync either way.
      initiativeRollInFlight = false;
      await loadGameState();
    }
    return;
  }

  // Human-versus-human initiative is deliberately submitted separately by
  // each seat. The database resolves the order only after both rolls arrive.
  if (!vsAiMode) {
    const { data: me, error: meError } = await db.from('btech_players')
      .select('id,seat_number')
      .eq('game_id', currentGameId).eq('user_id', currentUser.id).eq('role', 'player').maybeSingle();
    if (meError || !me) {
      logEvent(`Unable to identify your player seat: ${meError?.message || 'seat not found'}`, 'error');
      return;
    }
    myInitiativePlayerId = me.id;
    if (currentGameState.initiative_pending.some(roll => (typeof roll === 'string' ? roll : roll.player_id) === me.id)) return;
    const dice = roll2d6Detailed();
    const { data, error } = await db.rpc('submit_initiative_roll', {
      p_game_id: currentGameId,
      p_die_a: dice.dieA,
      p_die_b: dice.dieB
    });
    if (error) {
      logEvent(`Failed to submit initiative: ${error.message}`, 'error');
      return;
    }
    const result = data || {};
    if (result.status === 'tie') {
      logEvent(`Initiative tie — ${result.summary || 'both players rolled the same total'}. Both players re-roll.`, 'roll');
    } else if (result.status === 'resolved') {
      logEvent(`Initiative resolved — ${result.summary}`, 'roll');
    } else {
      logEvent(`Initiative rolled — P${me.seat_number} = ${dice.dieA} + ${dice.dieB} = ${dice.total}. Waiting for the other player.`, 'roll');
    }
    await loadGameState();
    return;
  }

  if (!isHost) return;

  // Get all players (including AI)
  const { data: players } = await db
    .from('btech_players')
    .select('*')
    .eq('game_id', currentGameId)
    .eq('role', 'player');

  if (!players || players.length < 1) return;

  // BattleTech initiative ties are re-rolled. Re-roll all participants so
  // both sides receive a fresh 2D6 result and the resulting order is unique.
  let initiativeRolls;
  const tiedRolls = [];
  do {
    initiativeRolls = players.map(p => {
      const dice = roll2d6Detailed();
      return {
        player_id: p.id,
        roll: dice.total,
        die_a: dice.dieA,
        die_b: dice.dieB,
        seat_number: p.seat_number,
        user_id: p.user_id,
        is_ai: p.is_ai === true
      };
    });
    const hasTie = new Set(initiativeRolls.map(r => r.roll)).size !== initiativeRolls.length;
    if (hasTie) tiedRolls.push(initiativeRolls);
  } while (tiedRolls.length > 0 && new Set(initiativeRolls.map(r => r.roll)).size !== initiativeRolls.length);

  // Sort ASCENDING — lowest goes FIRST (BattleTech convention)
  initiativeRolls.sort((a, b) => a.roll - b.roll);

  // Store in game state
  const { data: game } = await db
    .from('btech_games')
    .select('state')
    .eq('id', currentGameId)
    .single();

  const gameState = game?.state ? (typeof game.state === 'string' ? JSON.parse(game.state) : game.state) : {};
  gameState.initiative_order = initiativeRolls;
  gameState.initiative_rolls = initiativeRolls.map(r => ({ player_id: r.player_id, roll: r.roll, die_a: r.die_a, die_b: r.die_b }));
  gameState.initiative_winner = initiativeRolls[initiativeRolls.length - 1].player_id; // highest goes second
  gameState.initiative_round = currentGameState.round; // marks initiative as "done" for THIS round only
  gameState.active_player_player_id = initiativeRolls[0].player_id;
  const firstPlayerId = initiativeRolls[0].player_id;

  await db
    .from('btech_games')
    .update({
      current_phase: 'initiative',
      initiative_winner: gameState.initiative_winner,
      active_player_id: firstPlayerId,
      state: JSON.stringify(gameState)
    })
    .eq('id', currentGameId);

  // Update local state
  currentGameState.initiative_order = initiativeRolls;
  currentGameState.initiative_rolls = gameState.initiative_rolls;
  currentGameState.initiative_winner = gameState.initiative_winner;
  currentGameState.initiative_round = gameState.initiative_round;
  currentGameState.active_player_id = initiativeRolls[0].player_id;

  renderInitiativeDisplay();
  updateGameHeader();
  updateAdvanceButtonState();

  // Disable button after rolling
  const btn = document.getElementById('btn-roll-initiative');
  if (btn) btn.disabled = true;

  tiedRolls.forEach(tiedRound => {
    const tieSummary = tiedRound.map(r => `${r.is_ai ? 'AI' : 'P' + r.seat_number} = ${r.die_a} + ${r.die_b} = ${r.roll}`).join(', ');
    logEvent(`Initiative tie — ${tieSummary}. Re-rolling.`, 'roll');
  });
  const rollSummary = initiativeRolls.map((r, idx) =>
    `${r.is_ai ? 'AI' : 'P' + r.seat_number} = ${r.die_a} + ${r.die_b} = ${r.roll}${idx === 0 ? ' (1st)' : idx === initiativeRolls.length - 1 ? ' (last)' : ''}`
  ).join(', ');
  logEvent(`Initiative rolled — ${rollSummary}`, 'roll');
}

// Returns the player order established by Initiative: loser first, winner second.
function getPhasePlayerOrder() {
  return (currentGameState.initiative_order || []).map(p => p.player_id).filter(Boolean);
}

function getPlayerSeatById(playerId) {
  const entry = (currentGameState.initiative_order || []).find(p => p.player_id === playerId);
  // JSON from older saves may contain the seat as a string. Normalize it so
  // turn ownership cannot fail a strict comparison in the action controls.
  return entry?.seat_number == null ? null : Number(entry.seat_number);
}

function getActivePlayerSeat() {
  return getPlayerSeatById(currentGameState.active_player_id);
}

function isMyActiveTurn() {
  return mySeatNumber != null && getActivePlayerSeat() === mySeatNumber;
}

// Units that cannot take ANY action this phase: destroyed, shutdown, or an
// unconscious pilot (the server rejects moves/fires/punches for them with
// misleading "has not moved"-style errors, and waiting on a decision that
// can never be made wedges the phase — Issue #33, BT-6V7A R12). The weapon
// phase already skipped exactly these units via canFireFromWeaponPhaseStart;
// this is the same eligibility set, applied at the shared phase gate.
function phaseUnitsAbleToAct(mech) {
  return !mech.destroyed && !mech.shutdown &&
    (!mech.pilot?.consciousness || mech.pilot.consciousness === 'conscious');
}

function getPhaseUnitsForActivePlayer() {
  const seat = getActivePlayerSeat();
  if (seat == null) return [];
  return mechInstances.filter(m => m.owner === seat && (
    currentGameState.phase === 'weapon_attack' && typeof canFireFromWeaponPhaseStart === 'function'
      ? canFireFromWeaponPhaseStart(m)
      : phaseUnitsAbleToAct(m)
  ));
}

function determineMatchResult() {
  const survivingSeats = [...new Set(mechInstances.filter(mech => !mech.destroyed).map(mech => mech.owner))];
  if (survivingSeats.length > 1) return null;
  return {
    winner_seat: survivingSeats.length === 1 ? survivingSeats[0] : null,
    resolved_at: new Date().toISOString()
  };
}

function confirmConcedeCurrentMatch() {
  if (!currentGameId || mySeatNumber == null || currentGameState.match_result) return;
  showConfirmModal(
    'Concede Match?',
    'This immediately ends the match and awards victory to your opponent. This cannot be undone.',
    async () => {
      const concedeButton = document.getElementById('btn-concede-match');
      if (concedeButton) {
        concedeButton.disabled = true;
        concedeButton.textContent = 'Conceding…';
      }
      const { data, error } = await db.rpc('concede_btech_match', { p_game_id: currentGameId });
      if (error) {
        if (concedeButton) {
          concedeButton.disabled = false;
          concedeButton.textContent = 'Concede';
        }
        flashMoveWarning(error.message);
        logEvent(`Server rejected match concession: ${error.message}`, 'error');
        return;
      }
      const winner = data?.result?.winner_seat;
      logEvent(winner == null ? 'Match conceded — draw recorded.' : `Player ${mySeatNumber} conceded — Player ${winner} wins.`, 'phase');
      showGameToast('Match conceded. The battle report is ready.', 'success');
      await loadGameState();
    },
    'Concede Match',
    'Keep Playing'
  );
}

// Record a finished match once all of one side's 'Mechs are destroyed. The
// result lives in the shared state so both browsers, rejoining players, and
// spectators receive the same definitive outcome.
async function checkForMatchEnd() {
  if (currentGameState.match_result) {
    if (typeof settleCareerMatchIfNeeded === 'function') await settleCareerMatchIfNeeded();
    return currentGameState.match_result;
  }
  if (!vsAiMode) {
    const { data, error } = await db.rpc('resolve_btech_match_end', { p_game_id: currentGameId });
    if (error) {
      logEvent(`Unable to resolve match result: ${error.message}`, 'error');
      return null;
    }
    if (data?.status !== 'resolved') return null;
    const result = data.result;
    currentGameState.match_result = result;
    currentGameState.phase = 'end';
    currentGameState.active_player_id = null;
    const reason = result.reason === 'control' ? ' by objective control' : result.reason === 'breakthrough' ? ' by breakthrough' : '';
    logEvent(result.winner_seat == null ? 'Match complete — draw.' : `Match complete — Player ${result.winner_seat} wins${reason}.`, 'phase');
    await loadGameState();
    return result;
  }
  // Weapon attacks are simultaneous. A force destroyed by an earlier saved
  // result must still make every attack it was eligible for at phase start.
  if (currentGameState.phase === 'weapon_attack' && typeof canFireFromWeaponPhaseStart === 'function' &&
      mechInstances.some(mech => canFireFromWeaponPhaseStart(mech) && !mech.hasFired)) return null;
  const result = determineMatchResult();
  if (!result) return null;

  await gameStateWriteQueue;
  const { data: game, error: readError } = await db
    .from('btech_games')
    .select('state')
    .eq('id', currentGameId)
    .single();
  if (readError || !game) {
    logEvent(`Unable to record match result: ${readError?.message || 'game not found'}`, 'error');
    return null;
  }

  const gameState = game.state ? (typeof game.state === 'string' ? JSON.parse(game.state) : game.state) : {};
  if (gameState.match_result) {
    currentGameState.match_result = gameState.match_result;
    if (typeof settleCareerMatchIfNeeded === 'function') await settleCareerMatchIfNeeded();
    return gameState.match_result;
  }
  gameState.match_result = result;
  gameState.active_player_player_id = null;
  gameState.mech_instances = mechInstances.map(mech => ({ ...mech }));

  const { error: writeError } = await db
    .from('btech_games')
    .update({ current_phase: 'end', active_player_id: null, state: JSON.stringify(gameState) })
    .eq('id', currentGameId);
  if (writeError) {
    logEvent(`Unable to save match result: ${writeError.message}`, 'error');
    return null;
  }

  currentGameState.phase = 'end';
  currentGameState.active_player_id = null;
  currentGameState.match_result = result;
  logEvent(winnerLabel(gameState, result), 'phase');
  if (typeof settleCareerMatchIfNeeded === 'function') await settleCareerMatchIfNeeded();
  updateGameHeader();
  renderEndPanel();
  updateAdvanceButtonState();
  return result;
}

function winnerLabel(gameState, result) {
  const w = result.winner_seat;
  if (w == null || Number.isNaN(Number(w))) return 'Match complete — all forces destroyed. Draw.';
  // winner_seat holds the winning FORCE (SQL 161), not a seat. In coop a seat-2
  // lookup would misread force 2 (the AI) as "Team A" because seat 2 is
  // friendly there. Force 1 is always the friendly team A, force 2 the
  // opponent (AI in 1-a). Legacy games keep "Player N wins" wording.
  if (gameState && gameState.match_type === 'coop_skirmish') {
    return Number(w) === 1 ? 'Match complete — Team A wins.' : 'Match complete — the AI wins.';
  }
  return `Match complete — Player ${w} wins.`;
}

function activePlayerPhaseComplete(phase) {
  const units = getPhaseUnitsForActivePlayer();
  if (units.length === 0) return true;
  if (phase === 'movement') return units.every(m => m.hasMoved);
  if (phase === 'reaction') return units.every(m => m.hasReacted);
  if (phase === 'weapon_attack') return units.every(m => m.hasFired);
  if (phase === 'physical_attack') return units.every(m => m.hasPhysicalAttacked);
  if (phase === 'heat') return units.every(m => m.hasManagedHeat);
  return true;
}

function getNextPhasePlayerId() {
  const order = getPhasePlayerOrder();
  const idx = order.indexOf(currentGameState.active_player_id);
  return idx >= 0 && idx + 1 < order.length ? order[idx + 1] : null;
}

function resetReactionForRound() {
  mechInstances.forEach(m => {
    m.hasReacted = false;
    if (m.torsoFacing == null) m.torsoFacing = m.facing;
  });
}

function resetWeaponAttacksForRound() {
  mechInstances.forEach(m => {
    m.hasFired = false;
    m.weaponHeat = 0;
  });
}

function resetPhysicalAttacksForRound() {
  mechInstances.forEach(m => { m.hasPhysicalAttacked = false; });
}

function resetHeatManagementForRound() {
  mechInstances.forEach(m => { m.hasManagedHeat = false; });
}

function activePlayerHasLegalPhysicalAttack() {
  const attackers = getPhaseUnitsForActivePlayer().filter(m => !m.hasPhysicalAttacked);
  return attackers.some(hasLegalPhysicalAttack);
}

function anyLegalPhysicalAttackExists() {
  return mechInstances.some(hasLegalPhysicalAttack);
}

async function autoPassIneligiblePhysicalAttackers() {
  if (autoPassingIneligiblePhysicalAttacks || !currentGameId || currentGameState.phase !== 'physical_attack' || !isMyActiveTurn()) return false;
  const pending = getPhaseUnitsForActivePlayer().filter(mech =>
    !mech.hasPhysicalAttacked && !mech.shutdown &&
    (!mech.pilot?.consciousness || mech.pilot.consciousness === 'conscious'));
  const unavoidablePasses = pending.filter(mech => !hasLegalPhysicalAttack(mech))
    .slice(0, Math.min(currentActivationAllowance('physical_attack'), pending.length));
  if (!unavoidablePasses.length) return false;

  autoPassingIneligiblePhysicalAttacks = true;
  try {
    for (const mech of unavoidablePasses) {
      const { error } = await db.rpc('submit_simultaneous_physical_declaration', {
        p_game_id: currentGameId, p_attacker_instance_id: mech.instanceId,
        p_target_instance_id: null, p_attack_type: 'pass', p_limbs: []
      });
      if (error) {
        logEvent(`Could not automatically complete ${mechLabel(mech)}'s unavailable Physical Attack: ${error.message}`, 'error');
        return false;
      }
      logEvent(`${mechLabel(mech)} has no legal physical target — declaration completed automatically.`, 'phase');
    }
    return true;
  } finally {
    autoPassingIneligiblePhysicalAttacks = false;
  }
}

async function skipEmptyPhysicalPhase() {
  if (!currentGameId || currentGameState.phase !== 'physical_attack') return false;
  const { data: skipped, error } = await db.rpc('skip_empty_physical_phase', { p_game_id: currentGameId });
  if (error) {
    console.warn('Failed to check empty physical phase:', error);
    return false;
  }
  if (skipped) logEvent('Physical Attack complete — unavailable actions cleared and submitted attacks resolved before Heat.', 'phase');
  return skipped === true;
}

async function passRemainingPhysicalAttacks() {
  const pending = getPhaseUnitsForActivePlayer().filter(m => !m.hasPhysicalAttacked);
  if (!pending.length) return;
  const allowance = Math.min(currentActivationAllowance('physical_attack'), pending.length);
  for (const mech of pending.slice(0, allowance)) {
    const { error } = await db.rpc('submit_simultaneous_physical_declaration', {
      p_game_id: currentGameId, p_attacker_instance_id: mech.instanceId,
      p_target_instance_id: null, p_attack_type: 'pass', p_limbs: []
    });
    if (error) {
      logEvent(`Server rejected the Physical Attack pass: ${error.message}`, 'error');
      return;
    }
  }
  physicalAttackState = { attackerId: null, targetId: null, attackType: null, limbs: [] };
  await loadGameState();
  logEvent(`Player ${getActivePlayerSeat()} declined ${allowance} physical attack${allowance === 1 ? '' : 's'} in this activation.`, 'phase');
}

function beginPhaseForFirstPlayer(phase) {
  const order = getPhasePlayerOrder();
  currentGameState.active_player_id = order[0] || null;
  if (phase === 'movement') resetMovementForRound();
  if (phase === 'reaction') resetReactionForRound();
  if (phase === 'weapon_attack') resetWeaponAttacksForRound();
  if (phase === 'physical_attack') resetPhysicalAttacksForRound();
  if (phase === 'heat') resetHeatManagementForRound();
}

// Enforces that every required VTT step for the CURRENT phase is actually done
// before the group can move on — nothing gets skipped by clicking through.
function canAdvancePhase() {
  if (currentGameState.match_result) return { ok: false, reason: 'This match is complete.' };
  if ((currentGameState.phase === 'initiative' || currentGameState.phase === 'end') && !isHost) {
    return { ok: false, reason: 'The host advances this shared step.' };
  }
  if (currentGameState.phase === 'initiative') {
    const rolled = currentGameState.initiative_round === currentGameState.round &&
                   currentGameState.initiative_order && currentGameState.initiative_order.length > 0;
    if (!rolled) return { ok: false, reason: 'Roll Initiative before continuing to the Movement Phase.' };
  }
  if (['movement', 'reaction', 'weapon_attack', 'physical_attack', 'heat'].includes(currentGameState.phase)) {
    if (!currentGameState.active_player_id) {
      return { ok: false, reason: 'No active player is set for this phase.' };
    }
    const activeEntry = getActivePlayerRecord();
    if (!isMyActiveTurn() && !(vsAiMode && activeEntry?.is_ai)) {
      return { ok: false, reason: 'Wait for the active player to complete their turn.' };
    }
    if (!activePlayerPhaseComplete(currentGameState.phase)) {
      // The optional skip confirmation belongs only to the human who owns the
      // current turn. Never show it while an AI turn is finishing or handing
      // control across to the player.
      if (currentGameState.phase === 'physical_attack' && isMyActiveTurn() && activePlayerHasLegalPhysicalAttack()) {
        return { ok: true, reason: 'Legal physical attacks remain.', warning: true };
      }
      const phaseName = currentGameState.phase === 'movement'
        ? 'move'
        : currentGameState.phase === 'reaction'
          ? 'complete their Reaction'
          : currentGameState.phase === 'weapon_attack'
            ? 'complete their weapon attacks'
            : currentGameState.phase === 'physical_attack'
              ? 'complete their physical attacks'
              : 'complete heat management';
      return { ok: false, reason: `The active player must ${phaseName} all eligible 'Mechs first.` };
    }
  }
  return { ok: true, reason: '' };
}

function updateAdvanceButtonState() {
  const btn = document.getElementById('btn-advance-phase');
  if (!btn) return;
  // Human games advance automatically once each seat confirms its actions.
  // The button remains an AI-testing aid only.
  btn.hidden = !vsAiMode;
  if (!vsAiMode) return;
  const check = canAdvancePhase();
  btn.disabled = !check.ok;
  btn.title = check.ok ? 'Advance to the next phase' : check.reason;
  btn.style.opacity = check.ok ? '1' : '0.45';
  btn.style.cursor = check.ok ? 'pointer' : 'not-allowed';
  scheduleAiMatchAutoAdvance();
}

async function advancePhase(skipPhysicalWarning = false) {
  const check = canAdvancePhase();
  if (!check.ok) {
    flashMoveWarning(check.reason);
    return;
  }
  if (check.warning && !skipPhysicalWarning) {
    showConfirmModal(
      'Skip Physical Attacks?',
      'One or more legal punches or kicks are available. Continue anyway will record no physical attack for the remaining units and advance the phase.',
      async () => {
        await passRemainingPhysicalAttacks();
        advancePhase(true);
      },
      'Continue anyway',
      'Go back'
    );
    return;
  }

  const currentIdx = PHASE_ORDER.indexOf(currentGameState.phase);
  const nextIdx = currentIdx + 1;
  const prevRound = currentGameState.round;
  const prevPhaseLabel = PHASE_LABELS[currentGameState.phase] || currentGameState.phase;

  if (nextIdx >= PHASE_ORDER.length) {
    // End of round — start new round. Initiative must be rolled again, so clear last round's roll.
    const { data: game } = await db.from('btech_games').select('state').eq('id', currentGameId).single();
    const gameState = game?.state ? (typeof game.state === 'string' ? JSON.parse(game.state) : game.state) : {};
    gameState.initiative_order = [];
    gameState.initiative_rolls = [];
    gameState.initiative_round = null;
    gameState.initiative_winner = null;
    // End Phase cleans the round state after every player has explicitly
    // resolved heat in the Heat Management phase.
    mechInstances.forEach(m => {
      ensureMechCombatState(m);
      m.torsoFacing = m.facing;
      m.hasManagedHeat = false;
    });
    gameState.mech_instances = mechInstances;

    await db
      .from('btech_games')
      .update({
        current_round: currentGameState.round + 1,
        current_phase: 'initiative',
        initiative_winner: null,
        active_player_id: null,
        state: JSON.stringify(gameState)
      })
      .eq('id', currentGameId);

    currentGameState.round += 1;
    currentGameState.phase = 'initiative';
    currentGameState.active_player_id = null;
    currentGameState.initiative_order = [];
    currentGameState.initiative_rolls = [];
    currentGameState.initiative_round = null;
    currentGameState.initiative_winner = null;

    // Re-enable initiative rolling for the new round
    const initBtn = document.getElementById('btn-roll-initiative');
    if (initBtn) initBtn.disabled = false;

    logEvent(`End of Round ${prevRound} (${prevPhaseLabel}) — advancing to Round ${currentGameState.round}, Initiative Roll.`, 'phase');
  } else {
    // During unit-action phases, the active player completes their actions first.
    // Next Phase acts as a pass to the next player in Initiative order; only the
    // final player advances the game into the next phase.
    const samePhasePlayer = ['movement', 'reaction', 'weapon_attack', 'physical_attack', 'heat'].includes(currentGameState.phase)
      ? getNextPhasePlayerId()
      : null;

    if (samePhasePlayer) {
      currentGameState.active_player_id = samePhasePlayer;
      const samePhasePlayerId = getDatabaseActivePlayerId();
      const samePhaseState = makePhaseState();
      const { error: samePhaseError } = await db
        .from('btech_games')
        .update({ active_player_id: samePhasePlayerId, state: JSON.stringify(samePhaseState) })
        .eq('id', currentGameId);
      if (samePhaseError) {
        console.error('Failed to advance active player:', samePhaseError);
        logEvent(`Failed to advance active player: ${samePhaseError.message}`, 'error');
        return;
      }
      logEvent(`Round ${currentGameState.round}: ${prevPhaseLabel} — next player in Initiative order.`, 'phase');
    } else {
      let nextPhase = PHASE_ORDER[nextIdx];
      // AI games retain their local phase engine. Skip an empty physical phase
      // rather than asking both sides to pass through a phase with no choices.
      if (vsAiMode && nextPhase === 'physical_attack' && !anyLegalPhysicalAttackExists()) {
        nextPhase = 'heat';
        logEvent('No opposing \'Mechs are adjacent — Physical Attack skipped.', 'phase');
      }

      // Set the next phase AND its first active player in ONE database update.
      // Writing active_player_id = null first lets realtime briefly publish an
      // invalid state and can overwrite the local active player, preventing the
      // first player from selecting/moving a 'Mech.
      currentGameState.phase = nextPhase;
      if (['movement', 'reaction', 'weapon_attack', 'physical_attack', 'heat'].includes(nextPhase)) {
        beginPhaseForFirstPlayer(nextPhase);
      } else {
        currentGameState.active_player_id = null;
      }

      // Preserve match configuration on every phase transition. In
      // particular, vs_ai_mode controls both the AI scheduler and the
      // AI-only state writer; omitting it makes the next realtime reload turn
      // an AI match into a human match midway through a round.
      const transitionState = makePhaseState();

      const { error: phaseError } = await db
        .from('btech_games')
        .update({
          current_phase: nextPhase,
          active_player_id: getDatabaseActivePlayerId(),
          state: JSON.stringify(transitionState)
        })
        .eq('id', currentGameId);

      if (phaseError) {
        console.error('Failed to advance phase:', phaseError);
        logEvent(`Failed to advance to ${PHASE_LABELS[nextPhase] || nextPhase}: ${phaseError.message}`, 'error');
        return;
      }

      logEvent(`Round ${currentGameState.round}: ${prevPhaseLabel} → ${PHASE_LABELS[currentGameState.phase] || currentGameState.phase}.`, 'phase');
    }
  }

  cancelMovement();
  // Phase changes deliberately leave the board unselected. This keeps the
  // phase/log context visible until the player chooses a 'Mech themselves.
  selectedInstanceId = null;

  updateGameHeader();
  renderInitiativeDisplay();
  renderMovementPanel();
  renderReactionPanel();
  renderWeaponAttackPanel();
  renderPhysicalAttackPanel();
  renderHeatPanel();
  renderEndPanel();
  renderRoster();
  renderDetail();
  draw();
  updateAdvanceButtonState();

  // Trigger the AI for a newly active AI turn. The same helper is also used
  // when rejoining a game already waiting on the AI.
  scheduleActiveAiTurn();
}
