import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, TextInput,
  StyleSheet, SafeAreaView, Modal, Alert
} from 'react-native';
import { useLocalSearchParams, useRouter, useNavigation } from 'expo-router';
import { saveWorkoutLog, isPerformed, getBlockHistory } from '../store/workoutStore';
import { getAutoStart } from '../store/settingsStore';
import type { WorkoutLog, ExerciseLog } from '../store/workoutStore';
import * as Haptics from 'expo-haptics';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { speak, stopSpeech, playBell, speakCue, preloadCues, releaseCues, isAnnouncing } from '../utils/ttsService';
import {
  INTERVAL_MAP, SUBS, getSubs,
  flattenExercises, buildExerciseAnnouncementText,
  movementSummary, emomMinuteText,
} from '../utils/workoutAnnouncements';
import {
  eventsBetween, displayAt, fmtClock, blockKey, formatBlockResult, compareResults,
} from '../utils/blockTimer';
import type { BlockConfig, BlockEvent, BlockResult } from '../utils/blockTimer';
import type { IntervalDef } from '../utils/workoutAnnouncements';
import { findWorkout } from '../store/planStore';

const C = {
  bg: '#0a0a0a', card: '#141414', elevated: '#1c1c1c',
  text: '#f5f5f5', textMid: '#aaaaaa', textDim: '#666666',
  border: '#2a2a2a', borderLight: '#333333',
  lime: '#a3e635', cooldown: '#a78bfa', success: '#4ade80',
  rest: '#3b82f6', block: '#fb923c',
};
const PHASE_COLOR: Record<string, string> = {
  warmup: C.lime, work: C.lime, cooldown: C.cooldown, rest: C.rest,
};

// ── Speech helper ─────────────────────────────────────────────────────────────
function safeSpeak(text: string) {
  speak(text);
}

function announceExercise(ex: any) {
  safeSpeak(buildExerciseAnnouncementText(ex));
}

// ── Main component ────────────────────────────────────────────────────────────
type TimerMode = 'exercise' | 'rest' | 'interval_work' | 'interval_rest' | 'countdown';
const COUNTDOWN_CUES = ['3', '2', '1'];
// Lead-in before a timed set: 3-2-1 when you tap Start; a little longer when
// the player moves on by itself, so the exercise announcement fits before 3-2-1.
const LEAD_IN_SEC = 3;
const AUTO_LEAD_IN_SEC = 5;
// A lead-in or rest waits at "4" while the announcement is still speaking, so
// 3-2-1 never talks over it. Work timers never wait; the cap keeps a stuck
// audio callback from stalling the workout.
const HOLD_STEP_MS = 200;
const MAX_HOLD_MS = 6000;

const BLOCK_LABEL: Record<string, string> = { emom: 'EMOM', amrap: 'AMRAP', fortime: 'FOR TIME' };
function blockCfg(ex: any): BlockConfig {
  return { kind: ex.blockKind, totalSec: ex.totalSec ?? null, intervalSec: ex.intervalSec || 60 };
}
function blockKeyOf(ex: any): string {
  // Distance pieces key by distance too: 400 m repeats aren't 800 m repeats.
  return blockKey(ex.blockKind, (ex.movements || []).map((m: any) => m.distance > 0 ? `${m.name} ${m.distance} m` : m.name));
}
type BlockStatus = 'idle' | 'running' | 'paused' | 'finished';

export default function WorkoutPlayerScreen() {
  const { workoutId } = useLocalSearchParams<{ workoutId: string }>();
  const router = useRouter();
  const [view, setView] = useState<'list'|'exercise'>('list');
  const [exIdx, setExIdx] = useState(0);
  const [exerciseList, setExerciseList] = useState<any[]>([]);

  // Set logging — stores all sets for all exercises
  const [allSetLogs, setAllSetLogs] = useState<Record<number, any[]>>({});
  // How each exercise ended; unset means it was never reached.
  const [exerciseOutcome, setExerciseOutcome] = useState<Record<number, 'done' | 'skipped'>>({});
  const [swappedFrom, setSwappedFrom] = useState<Record<number, string>>({});

  // Timer state
  const [timerValue, setTimerValue] = useState(0);
  const [timerMode, setTimerMode] = useState<TimerMode>('exercise');
  const [timerRunning, setTimerRunning] = useState(false);
  const [countdown, setCountdown] = useState<number|null>(null);

  // Interval state
  const [intervalRound, setIntervalRound] = useState(1);
  const [intervalIsWork, setIntervalIsWork] = useState(true);

  const [showSwap, setShowSwap] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [currentSetIdx, setCurrentSetIdx] = useState(0);
  // Which of `sides` a timed unilateral exercise is on.
  const [sideIdx, setSideIdx] = useState(0);
  // True while the previous exercise's rest runs on this card as its lead-in.
  const [restBeforeStart, setRestBeforeStart] = useState(false);

  // Timed blocks (EMOM / AMRAP / For Time) — one clock for a whole section.
  const [blockStatus, setBlockStatus] = useState<BlockStatus>('idle');
  const [blockSec, setBlockSec] = useState(0);
  const [blockRounds, setBlockRounds] = useState(0);
  const [blockResults, setBlockResults] = useState<Record<number, BlockResult>>({});
  const [blockHistory, setBlockHistory] = useState<{ date: string; result: BlockResult }[]>([]);
  const [pendingResult, setPendingResult] = useState<BlockResult | null>(null);
  const [extraRepsInput, setExtraRepsInput] = useState('0');
  const blockRef = useRef<{ startMs: number; pausedAt: number | null; pausedMs: number; lastSec: number; cfg: BlockConfig; ex: any } | null>(null);
  const blockTickRef = useRef<any>(null);
  const blockRoundsRef = useRef(0);

  const tickRef = useRef<any>(null);
  const phaseRef = useRef<{ deadline: number; onDone: () => void; shown: number; pausedMsLeft: number | null; mode: TimerMode; heldMs: number } | null>(null);
  const sessionRef = useRef<any>(null);
  const autoStartRef = useRef(true);
  // Set by a natural hand-off to the next exercise: the rest (seconds) that
  // should lead into it. Null when the user jumped or skipped there.
  const leadInRef = useRef<number | null>(null);
  const startedAtRef = useRef(new Date().toISOString());
  // Set once the session has been saved or discarded, so the beforeRemove
  // guard lets the navigation through.
  const allowLeaveRef = useRef(false);
  const navigation = useNavigation();

  // The user's plan lives in storage (generated per user), so the workout
  // loads asynchronously: current plan, then travel, then older ids.
  const [workout, setWorkout] = useState<any>(null);
  useEffect(() => {
    let alive = true;
    findWorkout(workoutId).then(w => { if (alive) setWorkout(w); });
    return () => { alive = false; };
  }, [workoutId]);

  useEffect(() => {
    if (!workout) return;
    const exs = flattenExercises(workout);
    setExerciseList(exs);
    activateKeepAwakeAsync();
    // Load the 3-2-1 clips up front so the first digit doesn't pay player start-up cost.
    preloadCues(COUNTDOWN_CUES);
    getAutoStart().then(v => { autoStartRef.current = v; });
    sessionRef.current = setInterval(() => setElapsed(s => s + 1), 1000);
    return () => {
      deactivateKeepAwake();
      clearInterval(sessionRef.current);
      clearTimeout(tickRef.current);
      phaseRef.current = null;
      clearTimeout(blockTickRef.current);
      blockRef.current = null;
      releaseCues();
      stopSpeech();
    };
  }, [workout]);

  // Initialize exercise
  useEffect(() => {
    const ex = exerciseList[exIdx];
    if (!ex) return;
    stopPhase();
    stopBlock();
    setBlockStatus('idle');
    setBlockSec(0);
    setBlockRounds(0);
    blockRoundsRef.current = 0;
    setPendingResult(null);
    setBlockHistory([]);
    setTimerRunning(false);
    setIntervalRound(1);
    setIntervalIsWork(true);
    setTimerMode('exercise');
    setSideIdx(0);
    setRestBeforeStart(false);

    if (ex.type === 'sets') {
      // Unilateral exercises get one row per side per set, in authored side order.
      const sides: string[] | undefined = ex.sides;
      const totalRows = (ex.sets || 3) * (sides ? sides.length : 1);
      if (!allSetLogs[exIdx]) {
        const entries = Array.from({ length: totalRows }, (_, i) => {
          const side = sides ? sides[i % sides.length] : undefined;
          const plan = side ? ex.perSide[side] : { reps: ex.reps || 0, weight: ex.weight || 0 };
          const setNum = sides ? Math.floor(i / sides.length) + 1 : i + 1;
          return {
            reps: plan.reps,
            weight: plan.weight,
            plannedReps: plan.reps,
            plannedWeight: plan.weight,
            side,
            completed: false,
            completedAt: null as string | null,
            label: side ? `Set ${setNum} — ${side === 'left' ? 'Left' : 'Right'}` : `Set ${setNum}`,
          };
        });
        setAllSetLogs(prev => ({ ...prev, [exIdx]: entries }));
      }
    } else if (ex.type === 'block') {
      getBlockHistory(blockKeyOf(ex)).then(setBlockHistory).catch(() => {});
    } else {
      const intDef = INTERVAL_MAP[ex.name];
      setTimerValue(intDef ? intDef.workSec : (ex.duration || 0));
    }

    setTimeout(() => announceExercise(ex), 300);
    const leadIn = leadInRef.current;
    leadInRef.current = null;
    if (leadIn !== null) beginLeadIn(ex, leadIn);
  }, [exIdx, exerciseList]);

  // Timer callbacks close over the render that started them, so anything that
  // builds the session log reads through these instead of stale state.
  const liveRef = useRef({ exIdx, exerciseList, allSetLogs, exerciseOutcome, swappedFrom, elapsed, blockResults });
  liveRef.current = { exIdx, exerciseList, allSetLogs, exerciseOutcome, swappedFrom, elapsed, blockResults };

  const currentEx = exerciseList[exIdx];
  const setEntries = allSetLogs[exIdx] || [];
  const intDef = currentEx ? INTERVAL_MAP[currentEx.name] : null;

  // ── Timer engine ─────────────────────────────────────────────────────────────
  // One phase runs at a time (work, rest, interval, countdown). Remaining time is
  // derived from a wall-clock deadline and each tick is scheduled for the next
  // whole-second boundary, so ticks never drift or bunch up. The last 3 seconds
  // of every phase are the spoken 3-2-1 countdown. Side effects happen here,
  // never inside state updaters.
  function scheduleTick() {
    const p = phaseRef.current;
    if (!p) return;
    const msLeft = p.deadline - Date.now();
    const sec = Math.max(0, Math.ceil(msLeft / 1000));
    if (sec !== p.shown) {
      if (sec === 3 && (p.mode === 'countdown' || p.mode === 'rest') && p.heldMs < MAX_HOLD_MS && isAnnouncing()) {
        p.deadline += HOLD_STEP_MS;
        p.heldMs += HOLD_STEP_MS;
        tickRef.current = setTimeout(scheduleTick, HOLD_STEP_MS);
        return;
      }
      p.shown = sec;
      if (sec === 0) {
        phaseRef.current = null;
        tickRef.current = null;
        setTimerRunning(false);
        setCountdown(null);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        playBell();
        p.onDone();
        return;
      }
      setTimerValue(sec);
      if (sec <= 3) { setCountdown(sec); speakCue(String(sec)); }
      else setCountdown(null);
    }
    // Wake just after the next boundary (when `sec` drops by one).
    const untilNext = msLeft - (sec - 1) * 1000;
    tickRef.current = setTimeout(scheduleTick, Math.max(untilNext, 0) + 5);
  }

  function startPhase(seconds: number, mode: TimerMode, onDone: () => void) {
    stopPhase();
    phaseRef.current = { deadline: Date.now() + seconds * 1000, onDone, shown: -1, pausedMsLeft: null, mode, heldMs: 0 };
    setTimerMode(mode);
    setTimerRunning(true);
    scheduleTick();
  }

  function stopPhase() {
    clearTimeout(tickRef.current);
    tickRef.current = null;
    phaseRef.current = null;
    setCountdown(null);
  }

  function pausePhase() {
    const p = phaseRef.current;
    if (!p || p.pausedMsLeft !== null) return;
    clearTimeout(tickRef.current);
    tickRef.current = null;
    p.pausedMsLeft = Math.max(0, p.deadline - Date.now());
    setTimerRunning(false);
  }

  function resumePhase() {
    const p = phaseRef.current;
    if (!p || p.pausedMsLeft === null) return;
    p.deadline = Date.now() + p.pausedMsLeft;
    p.pausedMsLeft = null;
    setTimerRunning(true);
    scheduleTick();
  }

  function startRestTimer(seconds: number, onDone: () => void) {
    safeSpeak(`Rest. ${seconds} seconds.`);
    startPhase(seconds, 'rest', onDone);
  }

  function sideDuration(ex: any, side: number): number {
    return (ex.sides && ex.perSide[ex.sides[side]]?.duration) || ex.duration || 0;
  }

  // After a natural hand-off: run the previous exercise's rest here, counting
  // into this exercise, and auto-start it if it's timed.
  function beginLeadIn(ex: any, restSec: number) {
    const auto = autoStartRef.current && ex.type === 'time';
    if (restSec > 0) {
      setRestBeforeStart(true);
      startPhase(Math.max(restSec, auto ? AUTO_LEAD_IN_SEC : 0), 'rest', () => {
        setRestBeforeStart(false);
        setTimerMode('exercise');
        if (auto) startWork(0);
      });
    } else if (auto) {
      startPhase(AUTO_LEAD_IN_SEC, 'countdown', () => startWork(0));
    }
  }

  function startWithLeadIn() {
    const side = sideIdx;
    startPhase(LEAD_IN_SEC, 'countdown', () => startWork(side));
  }

  function startWork(side = sideIdx) {
    const ex = currentEx;
    if (!ex || ex.type !== 'time') return;

    if (intDef) {
      // Interval / Tabata mode
      safeSpeak(`Interval 1 of ${intDef.rounds}. ${intDef.workLabel}.`);
      runInterval(intDef, 1, true);
      return;
    }
    startPhase(sideDuration(ex, side), 'exercise', () => {
      // Unilateral holds run the next side straight away — no rest between sides.
      if (ex.sides && side < ex.sides.length - 1) {
        setSideIdx(side + 1);
        safeSpeak('Switch sides.');
        startWork(side + 1);
        return;
      }
      // The rest runs on the next exercise's card, leading into it.
      advanceExercise('done', ex.restAfter || 0);
    });
  }

  function runInterval(def: IntervalDef, round: number, isWork: boolean) {
    setIntervalRound(round);
    setIntervalIsWork(isWork);
    startPhase(isWork ? def.workSec : def.restSec, isWork ? 'interval_work' : 'interval_rest', () => {
      if (!isWork && round >= def.rounds) {
        safeSpeak('All intervals complete. Great work.');
        advanceExercise('done', currentEx?.restAfter || 0);
        return;
      }
      const nextIsWork = !isWork;
      const nextRound = nextIsWork ? round + 1 : round;
      safeSpeak(nextIsWork
        ? `Interval ${nextRound} of ${def.rounds}. ${def.workLabel}.`
        : `Rest. ${def.restLabel}.`);
      runInterval(def, nextRound, nextIsWork);
    });
  }

  // ── Block engine (EMOM / AMRAP / For Time) ───────────────────────────────────
  // Same approach as the phase timer: elapsed time comes from the wall clock,
  // ticks land just after each whole second, and every cue for a second fires
  // exactly once (blockTimer.eventsBetween), even if a tick arrives late.
  function blockElapsedMs() {
    const b = blockRef.current;
    if (!b) return 0;
    return (b.pausedAt ?? Date.now()) - b.startMs - b.pausedMs;
  }

  function stopBlock() {
    clearTimeout(blockTickRef.current);
    blockTickRef.current = null;
    blockRef.current = null;
  }

  function startBlock() {
    const ex = liveRef.current.exerciseList[liveRef.current.exIdx];
    if (!ex || ex.type !== 'block') return;
    stopBlock();
    blockRoundsRef.current = 0;
    setBlockRounds(0);
    blockRef.current = { startMs: Date.now(), pausedAt: null, pausedMs: 0, lastSec: -1, cfg: blockCfg(ex), ex };
    setBlockStatus('running');
    setTimerMode('exercise');
    blockTick();
  }

  function blockTick() {
    const b = blockRef.current;
    if (!b || b.pausedAt !== null) return;
    const ms = blockElapsedMs();
    const sec = Math.floor(ms / 1000);
    if (sec !== b.lastSec) {
      const events = eventsBetween(b.cfg, b.lastSec, sec);
      b.lastSec = sec;
      setBlockSec(sec);
      for (const e of events) {
        if (e.type === 'end') { onBlockEvent(b.ex, e); finishBlock('end'); return; }
        onBlockEvent(b.ex, e);
      }
    }
    blockTickRef.current = setTimeout(blockTick, 1000 - (ms % 1000) + 5);
  }

  function onBlockEvent(ex: any, e: BlockEvent) {
    switch (e.type) {
      case 'start':
        // The 3-2-1 lead-in already rang the bell. EMOM's first minute
        // announcement doubles as "go".
        if (ex.blockKind !== 'emom') safeSpeak('Go!');
        break;
      case 'interval': {
        if (e.index > 0) {
          playBell();
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        }
        const mv = ex.movements[e.index % ex.movements.length];
        safeSpeak(emomMinuteText(e.index + 1, e.of, mv));
        break;
      }
      case 'countdown':
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        speakCue(String(e.n));
        break;
      case 'halfway': safeSpeak('Halfway.'); break;
      case 'oneMinute': safeSpeak('One minute left.'); break;
      case 'end':
        playBell();
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        safeSpeak(ex.blockKind === 'fortime' ? 'Time cap.' : 'Time.');
        break;
    }
  }

  function pauseBlock() {
    const b = blockRef.current;
    if (!b || b.pausedAt !== null) return;
    clearTimeout(blockTickRef.current);
    b.pausedAt = Date.now();
    setBlockStatus('paused');
  }

  function resumeBlock() {
    const b = blockRef.current;
    if (!b || b.pausedAt === null) return;
    b.pausedMs += Date.now() - b.pausedAt;
    b.pausedAt = null;
    setBlockStatus('running');
    blockTick();
  }

  function toggleBlock() {
    if (timerMode === 'countdown' && phaseRef.current) {
      if (timerRunning) pausePhase(); else resumePhase();
      return;
    }
    if (blockStatus === 'running') pauseBlock();
    else if (blockStatus === 'paused') resumeBlock();
    else if (blockStatus === 'idle') startPhase(LEAD_IN_SEC, 'countdown', startBlock);
  }

  function addRound(delta: 1 | -1) {
    const b = blockRef.current;
    if (!b) return;
    const n = Math.max(0, blockRoundsRef.current + delta);
    blockRoundsRef.current = n;
    setBlockRounds(n);
    Haptics.impactAsync(delta > 0 ? Haptics.ImpactFeedbackStyle.Heavy : Haptics.ImpactFeedbackStyle.Light);
    if (delta < 0) return;
    const target = b.ex.blockKind === 'fortime' ? (b.ex.rounds || 1) : 0;
    if (target && n >= target) { finishBlock('done'); return; }
    safeSpeak(`Round ${n}.`);
  }

  // reason: 'end' = clock/cap ran out, 'done' = For Time finished,
  // 'stopped' = ended early by the athlete.
  function finishBlock(reason: 'end' | 'done' | 'stopped') {
    const b = blockRef.current;
    if (!b) return;
    const sec = Math.min(Math.floor(blockElapsedMs() / 1000), b.cfg.totalSec ?? Infinity);
    const ex = b.ex;
    stopBlock();
    setBlockSec(sec);
    setBlockStatus('finished');
    const base = { kind: ex.blockKind, key: blockKeyOf(ex), label: ex.displayName || ex.name } as const;
    let result: BlockResult;
    if (ex.blockKind === 'emom') {
      const planned = Math.round((ex.totalSec || 0) / (ex.intervalSec || 60));
      const done = reason === 'end' ? planned : Math.floor(sec / (ex.intervalSec || 60));
      result = { ...base, intervalsDone: done, intervalsPlanned: planned };
    } else if (ex.blockKind === 'amrap') {
      result = { ...base, rounds: blockRoundsRef.current, extraReps: 0 };
    } else {
      const target = ex.rounds || 1;
      result = reason === 'done'
        ? { ...base, timeSec: sec, rounds: target, capped: false }
        : { ...base, timeSec: sec, rounds: blockRoundsRef.current, capped: true };
      if (reason === 'done') safeSpeak('Done. Nice work.');
    }
    setExtraRepsInput('0');
    setPendingResult(result);
  }

  function confirmEndBlockEarly() {
    pauseBlock();
    Alert.alert('End this block now?', 'What you have done so far is saved as your result.', [
      { text: 'Keep going', style: 'cancel', onPress: () => resumeBlock() },
      { text: 'End block', onPress: () => finishBlock('stopped') },
    ]);
  }

  function saveBlockResult() {
    if (!pendingResult) return;
    const result = pendingResult.kind === 'amrap'
      ? { ...pendingResult, extraReps: Math.max(0, parseInt(extraRepsInput, 10) || 0) }
      : pendingResult;
    const idx = liveRef.current.exIdx;
    const next = { ...liveRef.current.blockResults, [idx]: result };
    liveRef.current.blockResults = next;
    setBlockResults(next);
    setPendingResult(null);
    advanceExercise('done', liveRef.current.exerciseList[idx]?.restAfter || 0);
  }

  function toggleTimer() {
    if (timerRunning) pausePhase();
    else if (phaseRef.current) resumePhase();
    else startWithLeadIn();
  }

  function advanceExercise(outcome: 'done' | 'skipped' = 'done', restBeforeNext = 0) {
    stopPhase();
    setTimerRunning(false);
    const { exIdx: idx, exerciseList: list } = liveRef.current;
    leadInRef.current = outcome === 'done' ? restBeforeNext : null;
    const outcomes = { ...liveRef.current.exerciseOutcome, [idx]: outcome };
    liveRef.current.exerciseOutcome = outcomes;
    setExerciseOutcome(outcomes);
    if (idx < list.length - 1) {
      setExIdx(i => i + 1);
    } else {
      handleComplete();
    }
  }

  // After a set is completed (or skipped), rest and progression happen on
  // their own — no separate "Next/Rest" tap needed.
  function progressAfterSetChange(updatedEntries: any[], idx: number) {
    const ex = currentEx;
    const completedSets = updatedEntries.filter((e: any) => e.completed).length;
    const nextRow = updatedEntries[idx + 1];
    if (completedSets >= updatedEntries.length) {
      // Circuit items carry the rest that follows them (round rest included).
      advanceExercise('done', ex?.restAfterLast || 0);
    } else if (ex?.sides && nextRow && !nextRow.completed && nextRow.side !== updatedEntries[idx].side
               && Math.floor((idx + 1) / ex.sides.length) === Math.floor(idx / ex.sides.length)) {
      // Other side of the same set is next: no rest in between.
      safeSpeak('Switch sides.');
    } else if (ex?.restAfter > 0) {
      startRestTimer(ex.restAfter, () => {
        safeSpeak('Next set.');
        setTimerMode('exercise');
      });
    }
  }

  function skipExercise() {
    stopPhase();
    stopBlock();
    setTimerRunning(false);
    stopSpeech();
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    advanceExercise('skipped');
  }

  function skipSet(idx: number) {
    const entries = allSetLogs[exIdx] || [];
    if (entries[idx]?.completed) return;
    const updated = entries.map((e: any, i: number) => i === idx ? { ...e, completed: true, skipped: true } : e);
    setAllSetLogs(prev => ({ ...prev, [exIdx]: updated }));
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    progressAfterSetChange(updated, idx);
  }

  // Ends the rest early and carries on exactly as if it had run out.
  function skipRest() {
    const phase = phaseRef.current;
    stopPhase();
    setTimerRunning(false);
    setTimerMode('exercise');
    phase?.onDone();
  }

  function buildSessionLog(status: WorkoutLog['status']): WorkoutLog {
    const { exerciseList: list, allSetLogs: sets, exerciseOutcome: outcomes, swappedFrom: swaps, elapsed: secs, blockResults: results } = liveRef.current;
    const exercises = list.map((ex, i): ExerciseLog => {
      if (ex.type === 'block') {
        const outcome = outcomes[i];
        // Turn the result into performed set rows so weekly/monthly volume
        // still counts the work done inside the block.
        const r = results[i];
        const mvs: any[] = ex.movements || [];
        const done: any[] = !r ? [] :
          r.kind === 'emom' ? Array.from({ length: r.intervalsDone || 0 }, (_, m) => mvs[m % mvs.length]) :
          Array.from({ length: r.rounds || 0 }).flatMap(() => mvs);
        const blockSets = done
          .filter(m => m && m.type !== 'time')
          .map((m, n) => ({
            setNumber: n + 1, reps: m.reps || 0, weight: m.weight || 0,
            plannedReps: m.reps || 0, plannedWeight: m.weight || 0,
            completed: true, skipped: false, timestamp: '',
          }));
        return {
          exerciseName: ex.displayName || ex.name,
          type: 'block',
          sets: blockSets,
          plannedSets: 0,
          completed: outcome === 'done' && !!results[i],
          skipped: outcome === 'skipped',
          ...(results[i] ? { result: results[i] } : {}),
        };
      }
      const entries = sets[i] || [];
      const outcome = outcomes[i];
      const setLogs = entries.map((e: any, n: number) => ({
        setNumber: n + 1,
        reps: e.reps,
        weight: e.weight,
        plannedReps: e.plannedReps ?? ex.reps ?? 0,
        plannedWeight: e.plannedWeight ?? ex.weight ?? 0,
        completed: !!e.completed,
        skipped: !!e.skipped,
        ...(e.side ? { side: e.side } : {}),
        timestamp: e.completedAt || '',
      }));
      const anyPerformed = setLogs.some(isPerformed);
      return {
        exerciseName: ex.displayName || ex.name,
        type: ex.type === 'sets' ? 'sets' : 'time',
        sets: setLogs,
        plannedSets: ex.type === 'sets' ? entries.length || (ex.sets || 0) : 0,
        completed: ex.type === 'sets' ? anyPerformed : outcome === 'done',
        skipped: outcome === 'skipped' || (ex.type === 'sets' && !!outcome && !anyPerformed),
        ...(swaps[i] ? { swappedFrom: swaps[i] } : {}),
      };
    });
    return {
      schemaVersion: 2,
      id: workout.id,
      startedAt: startedAtRef.current,
      completedAt: new Date().toISOString(),
      durationMinutes: Math.round(secs / 60),
      exercises,
      plannedExerciseCount: list.length,
      completedExerciseCount: exercises.filter(e => e.completed).length,
      status,
      ...(workout.travel ? { travel: true } : {}),
    };
  }

  async function finishSession(requested: 'complete' | 'partial') {
    let log = buildSessionLog(requested);
    // Reaching the end by skipping everything isn't a completed workout.
    if (log.completedExerciseCount === 0) log = { ...log, status: 'skipped' };
    const status = log.status;
    allowLeaveRef.current = true;
    try {
      await saveWorkoutLog(log);
    } catch (e) {
      console.warn('saveWorkoutLog failed:', e);
    }
    // Block rows are derived from the round count, not logged sets — keep them out of "Sets x / y".
    const setsDone = log.exercises.reduce((n, ex) => n + (ex.type === 'block' ? 0 : ex.sets.filter(isPerformed).length), 0);
    const setsPlanned = log.exercises.reduce((n, ex) => n + ex.plannedSets, 0);
    const volume = log.exercises.reduce((v, ex) =>
      v + ex.sets.filter(isPerformed).reduce((sv, st) => sv + st.reps * st.weight, 0), 0);
    router.replace({
      pathname: '/complete',
      params: {
        workoutId: workout.id,
        status,
        duration: String(log.durationMinutes),
        setsDone: String(setsDone),
        setsPlanned: String(setsPlanned),
        exercisesDone: String(log.completedExerciseCount),
        exercisesPlanned: String(log.plannedExerciseCount),
        volume: String(volume),
      },
    });
  }

  function handleComplete() {
    safeSpeak('Workout complete. Great job today.');
    finishSession('complete');
  }

  // Leaving mid-workout must never silently discard what was logged.
  function confirmExit(onDiscard: () => void) {
    const { allSetLogs: sets, exerciseOutcome: outcomes } = liveRef.current;
    const anyProgress = Object.keys(outcomes).length > 0 || !!blockRef.current ||
      Object.values(sets).some(entries => entries.some((e: any) => e.completed));
    if (!anyProgress) {
      allowLeaveRef.current = true;
      stopSpeech();
      onDiscard();
      return;
    }
    // Timers keep running under the alert so "Keep going" resumes seamlessly.
    Alert.alert(
      'End workout?',
      'Mark it complete, save what you have done as a partial session, or discard it.',
      [
        { text: 'Mark complete', onPress: () => { stopSpeech(); handleComplete(); } },
        { text: 'Save as partial', onPress: () => { stopSpeech(); finishSession('partial'); } },
        { text: 'Discard', style: 'destructive', onPress: () => { allowLeaveRef.current = true; stopSpeech(); onDiscard(); } },
        { text: 'Keep going', style: 'cancel' },
      ],
    );
  }

  useEffect(() => {
    return navigation.addListener('beforeRemove', (e: any) => {
      if (allowLeaveRef.current) return;
      e.preventDefault();
      confirmExit(() => navigation.dispatch(e.data.action));
    });
  }, [navigation]);

  function updateSetEntry(idx: number, field: 'reps' | 'weight', value: number) {
    setAllSetLogs(prev => ({
      ...prev,
      [exIdx]: (prev[exIdx] || []).map((e: any, i: number) =>
        i === idx ? { ...e, [field]: value } : e
      )
    }));
  }

  function toggleSetComplete(idx: number) {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    const entries = allSetLogs[exIdx] || [];
    const wasCompleted = !!entries[idx]?.completed;
    const updated = entries.map((e: any, i: number) =>
      i === idx ? { ...e, completed: !e.completed, completedAt: e.completed ? null : new Date().toISOString() } : e
    );
    setAllSetLogs(prev => ({ ...prev, [exIdx]: updated }));
    // Only auto-progress on the completing tap, not on un-checking a set.
    if (!wasCompleted) progressAfterSetChange(updated, idx);
  }

  function doSwap(sub: any) {
    const original = exerciseList[exIdx];
    setSwappedFrom(prev => ({ ...prev, [exIdx]: prev[exIdx] || original?.displayName || original?.name }));
    setExerciseList(prev => prev.map((ex, i) => i === exIdx ? { ...sub, sectionName: ex.sectionName, restAfter: ex.restAfter, displayName: sub.name } : ex));
    setAllSetLogs(prev => { const n = { ...prev }; delete n[exIdx]; return n; });
    setShowSwap(false);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }

  const elapsedStr = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  const isResting = timerMode === 'rest';
  const isBlock = currentEx?.type === 'block';
  const phaseColor = isResting ? C.rest : isBlock ? C.block : PHASE_COLOR[currentEx?.phase || 'work'];

  // ── Block view (EMOM / AMRAP / For Time) ─────────────────────────────────────
  function renderBlock() {
    const ex = currentEx;
    const cfg = blockCfg(ex);
    const d = displayAt(cfg, blockSec);
    const kind: string = ex.blockKind;
    const inLeadIn = timerMode === 'countdown' && countdown !== null;
    const gettingReady = timerMode === 'countdown';
    const started = blockStatus !== 'idle';
    const mvs: any[] = ex.movements || [];
    const curMv = kind === 'emom' ? mvs[d.intervalIdx % mvs.length] : null;
    const nextMv = kind === 'emom' && d.intervalIdx + 1 < d.intervals ? mvs[(d.intervalIdx + 1) % mvs.length] : null;
    const last = blockHistory[blockHistory.length - 1]?.result;
    const best = blockHistory.reduce<BlockResult | null>((b, h) => (!b || compareResults(h.result, b) > 0 ? h.result : b), null);
    const minuteFrac = kind === 'emom' ? 1 - d.mainSec / cfg.intervalSec : cfg.totalSec ? Math.min(1, blockSec / cfg.totalSec) : 0;
    const btnLabel = gettingReady
      ? (timerRunning ? '⏸  Pause' : '▶  Resume')
      : blockStatus === 'running' ? '⏸  Pause' : blockStatus === 'paused' ? '▶  Resume' : '▶  Start';

    return (
      <View>
        <View style={[s.timerBlock, { paddingVertical: 12 }]}>
          {kind === 'emom' && started && (
            <View style={s.intervalRow}>
              <View style={[s.intervalPill, { backgroundColor: C.block + '33' }]}>
                <Text style={[s.intervalPillText, { color: C.block }]}>MINUTE</Text>
              </View>
              <Text style={s.intervalCount}>{d.intervalIdx + 1} / {d.intervals}</Text>
            </View>
          )}

          {inLeadIn ? (
            <Text style={[s.timerNum, { color: C.lime, fontSize: 100 }]}>{countdown}</Text>
          ) : (
            <Text style={[s.timerNum, (countdown === null && blockStatus === 'running' && d.totalLeft !== null && (kind === 'emom' ? d.mainSec : d.totalLeft) <= 3) && { color: C.lime }]}>
              {started ? fmtClock(d.mainSec) : fmtClock(kind === 'emom' ? cfg.intervalSec : kind === 'amrap' ? (cfg.totalSec || 0) : 0)}
            </Text>
          )}
          <Text style={s.timerLabel}>
            {gettingReady ? 'GET READY'
              : blockStatus === 'paused' ? 'PAUSED'
              : blockStatus === 'finished' ? 'FINISHED'
              : kind === 'emom' ? 'LEFT THIS MINUTE'
              : kind === 'amrap' ? 'REMAINING'
              : cfg.totalSec ? `ELAPSED  ·  CAP ${fmtClock(cfg.totalSec)}` : 'ELAPSED'}
          </Text>

          {started && (
            <View style={s.blockBar}>
              <View style={[s.blockBarFill, { width: `${Math.round(minuteFrac * 100)}%` }]} />
            </View>
          )}
          {kind === 'emom' && started && d.totalLeft !== null && (
            <Text style={s.blockSub}>Total left {fmtClock(d.totalLeft)}</Text>
          )}

          {blockStatus !== 'finished' && (
            <TouchableOpacity style={[s.timerBtn, { backgroundColor: C.block, marginTop: 14 }]} onPress={toggleBlock}>
              <Text style={s.timerBtnText}>{btnLabel}</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* EMOM: what to do this minute */}
        {kind === 'emom' && curMv && (
          <View style={s.blockNow}>
            <Text style={s.blockNowLabel}>{started ? 'THIS MINUTE' : 'MINUTE 1'}</Text>
            <Text style={s.blockNowName}>{curMv.name}</Text>
            <Text style={s.blockNowMeta}>{movementSummary(curMv)}</Text>
            {nextMv && <Text style={s.blockNext}>Next minute: {nextMv.name} · {movementSummary(nextMv)}</Text>}
          </View>
        )}

        {/* AMRAP / For Time: round counter */}
        {(kind === 'amrap' || (kind === 'fortime' && (ex.rounds || 1) > 1)) && (
          <View style={s.roundBox}>
            <View style={{ flex: 1 }}>
              <Text style={s.blockNowLabel}>{kind === 'amrap' ? 'ROUNDS DONE' : `ROUNDS DONE  ·  OF ${ex.rounds}`}</Text>
              <Text style={s.roundNum}>{blockRounds}</Text>
            </View>
            <TouchableOpacity
              style={[s.roundMinus, !started && { opacity: 0.3 }]}
              disabled={!started || blockStatus === 'finished'}
              onPress={() => addRound(-1)}
            >
              <Text style={s.roundMinusText}>−</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.roundPlus, (blockStatus !== 'running') && { opacity: 0.35 }]}
              disabled={blockStatus !== 'running'}
              onPress={() => addRound(1)}
            >
              <Text style={s.roundPlusText}>+1 ROUND</Text>
            </TouchableOpacity>
          </View>
        )}

        {kind === 'fortime' && (blockStatus === 'running' || blockStatus === 'paused') && (
          <TouchableOpacity style={s.doneBtn} onPress={() => finishBlock('done')}>
            <Text style={s.doneBtnText}>DONE ✓  Stop the clock</Text>
          </TouchableOpacity>
        )}

        {/* The round / rotation */}
        <View style={s.setLogBlock}>
          <Text style={s.setLogTitle}>
            {kind === 'emom' ? 'Rotation — one movement per minute' : kind === 'amrap' ? 'One round' : (ex.rounds || 1) > 1 ? `One round (×${ex.rounds})` : 'The work'}
          </Text>
          {mvs.map((m: any, i: number) => {
            const active = kind === 'emom' && started && i === d.intervalIdx % mvs.length;
            return (
              <View key={i} style={[s.setRow, active && { backgroundColor: C.block + '18' }]}>
                <Text style={[s.setLabel, { width: 28, color: active ? C.block : C.textDim }]}>{kind === 'emom' ? `M${i + 1}` : `${i + 1}.`}</Text>
                <Text style={[s.mvName, active && { color: C.text }]}>{m.name}</Text>
                <Text style={s.mvMeta}>{movementSummary(m)}</Text>
              </View>
            );
          })}
        </View>

        {(last || best) && (
          <View style={s.restHint}>
            <Text style={s.restHintText}>
              {last ? `Last time: ${formatBlockResult(last)}` : ''}
              {best && blockHistory.length > 1 ? `   ·   Best: ${formatBlockResult(best)}` : ''}
            </Text>
          </View>
        )}

        {(blockStatus === 'running' || blockStatus === 'paused') && (
          <TouchableOpacity style={{ alignItems: 'center', padding: 14 }} onPress={confirmEndBlockEarly}>
            <Text style={{ color: C.textMid, fontSize: 13 }}>End block early</Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }

  if (!workout) {
    return (
      <SafeAreaView style={s.safe}>
        <View style={s.header}>
          <TouchableOpacity onPress={() => { allowLeaveRef.current = true; router.back(); }}><Text style={s.backBtn}>✕  Close</Text></TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  // ── LIST VIEW ────────────────────────────────────────────────────────────────
  if (view === 'list') {
    const sections: Record<string, any[]> = {};
    exerciseList.forEach((ex, i) => {
      if (!sections[ex.sectionName]) sections[ex.sectionName] = [];
      sections[ex.sectionName].push({ ...ex, idx: i });
    });
    return (
      <SafeAreaView style={s.safe}>
        <View style={s.header}>
          <TouchableOpacity onPress={() => router.back()}><Text style={s.backBtn}>✕  End / Finish</Text></TouchableOpacity>
          <Text style={s.headerTitle} numberOfLines={1}>{workout.title}</Text>
          <Text style={s.elapsedText}>{elapsedStr}</Text>
        </View>
        <ScrollView style={s.scroll} showsVerticalScrollIndicator={false}>
          {Object.entries(sections).map(([sectionName, exs]) => (
            <View key={sectionName} style={s.section}>
              <Text style={s.sectionLabel}>{sectionName.toUpperCase()}</Text>
              {exs.map((ex) => {
                const isDone = ex.idx < exIdx;
                const isCurrent = ex.idx === exIdx;
                const def = INTERVAL_MAP[ex.name];
                return (
                  <TouchableOpacity key={ex.idx} style={[s.exRow, isCurrent && s.exRowCurrent, isDone && s.exRowDone]} onPress={() => { setExIdx(ex.idx); setView('exercise'); }}>
                    <View style={[s.exDot, { backgroundColor: isCurrent ? C.lime : isDone ? C.success : C.elevated }]}>
                      <Text style={[s.exDotText, { color: (isCurrent || isDone) ? C.bg : C.textMid }]}>{isDone ? '✓' : ex.idx + 1}</Text>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={[s.exRowName, isDone && { color: C.textDim }]}>{ex.displayName || ex.name}</Text>
                      <Text style={s.exRowMeta}>
                        {ex.type === 'block'
                          ? `${BLOCK_LABEL[ex.blockKind]} · ${ex.blockKind === 'fortime'
                              ? `${ex.rounds > 1 ? `${ex.rounds} rounds` : 'for time'}${ex.totalSec ? ` · ${Math.round(ex.totalSec / 60)} min cap` : ''}`
                              : `${Math.round((ex.totalSec || 0) / 60)} min`} · ${ex.movements.length} movements`
                          : ex.type === 'sets'
                          ? `${ex.sets} sets × ${ex.reps} reps${ex.weight > 0 ? ` · ${ex.weight} lb` : ''}${ex.sides ? ' · each side' : ''}`
                          : def
                            ? `${def.isTabata ? 'Tabata · ' : ''}${def.rounds} rounds · ${def.workSec}s on / ${def.restSec}s off`
                            : `${Math.floor((ex.duration||0)/60)}:${String((ex.duration||0)%60).padStart(2,'0')}${ex.sides ? ' each side' : ''}`}
                        {ex.restAfter > 0 && !def && ex.type !== 'block' ? ` · ${ex.restAfter}s rest` : ''}
                        {ex.roundLabel ? ` · ${ex.roundLabel}` : ''}
                      </Text>
                    </View>
                    {isCurrent && <Text style={s.currentTag}>Current ▶</Text>}
                  </TouchableOpacity>
                );
              })}
            </View>
          ))}
          <View style={{ height: 100 }} />
        </ScrollView>
        <View style={s.controls}>
          <TouchableOpacity style={[s.nextBtn, { backgroundColor: C.lime }]} onPress={() => setView('exercise')}>
            <Text style={s.nextBtnText}>▶  Resume Current Exercise</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  // ── EXERCISE VIEW ────────────────────────────────────────────────────────────
  if (!currentEx) return null;
  const progress = (exIdx / exerciseList.length) * 100;
  const timerMins = Math.floor(timerValue / 60);
  const timerSecs = timerValue % 60;
  const timerDisplay = timerMins > 0
    ? `${timerMins}:${String(timerSecs).padStart(2, '0')}`
    : `${timerSecs}`;

  return (
    <SafeAreaView style={s.safe}>
      <View style={s.header}>
        <TouchableOpacity onPress={() => setView('list')}><Text style={s.backBtn}>≡  All Exercises</Text></TouchableOpacity>
        <Text style={s.elapsedText}>{elapsedStr}</Text>
        {/* Leaving goes through confirmExit, which offers "Mark complete". */}
        <TouchableOpacity onPress={() => router.back()}><Text style={[s.backBtn, { color: C.lime, marginLeft: 12 }]}>Finish ✓</Text></TouchableOpacity>
      </View>
      <View style={s.progressWrap}>
        <View style={[s.progressFill, { width: `${progress}%`, backgroundColor: phaseColor }]} />
      </View>
      <Text style={s.progressText}>{exIdx + 1} of {exerciseList.length}  ·  {currentEx.sectionName}{currentEx.roundLabel ? `  ·  ${currentEx.roundLabel}` : ''}</Text>

      <ScrollView style={s.scroll} showsVerticalScrollIndicator={false}>
        {/* Phase / Rest badge */}
        <View style={[s.phaseBadge, { backgroundColor: phaseColor + '22', borderColor: phaseColor + '55' }]}>
          <Text style={[s.phaseBadgeText, { color: phaseColor }]}>
            {isResting ? 'REST' :
             isBlock ? BLOCK_LABEL[currentEx.blockKind] :
             currentEx.sides && currentEx.type === 'time' ? `${currentEx.sides[sideIdx].toUpperCase()} SIDE` :
             currentEx.phase === 'warmup' ? 'Warm-up' :
             currentEx.phase === 'cooldown' ? 'Cool-down' : 'Work'}
          </Text>
        </View>

        <Text style={s.exName}>{isResting ? 'Rest' : (currentEx.displayName || currentEx.name)}</Text>

        {!isResting && <View style={s.cueBox}><Text style={s.cueText}>{currentEx.cue}</Text></View>}

        {/* Timer display */}
        {isBlock && !isResting ? renderBlock() : (currentEx.type === 'time' || isResting) ? (
          <View style={s.timerBlock}>
            {/* Tabata / Interval counter */}
            {intDef && !isResting && timerMode !== 'countdown' && (
              <View style={s.intervalRow}>
                <View style={[s.intervalPill, { backgroundColor: intervalIsWork ? C.lime + '33' : C.rest + '33' }]}>
                  <Text style={[s.intervalPillText, { color: intervalIsWork ? C.lime : C.rest }]}>
                    {intDef.isTabata ? 'TABATA · ' : ''}{intervalIsWork ? 'WORK' : 'REST'}
                  </Text>
                </View>
                <Text style={s.intervalCount}>{intervalRound} / {intDef.rounds}</Text>
              </View>
            )}

            {/* Countdown overlay */}
            {countdown !== null ? (
              <Text style={[s.timerNum, { color: C.lime, fontSize: 100 }]}>{countdown}</Text>
            ) : (
              <Text style={[s.timerNum, isResting && { color: C.rest }]}>{timerDisplay}</Text>
            )}

            <Text style={[s.timerLabel, isResting && { color: C.rest }]}>
              {isResting ? 'REST' : timerMode === 'countdown' ? 'GET READY' : (intDef ? (intervalIsWork ? 'WORK' : 'REST') : 'remaining')}
            </Text>

            {!isResting && (
              <TouchableOpacity style={[s.timerBtn, { backgroundColor: phaseColor }]} onPress={toggleTimer}>
                <Text style={s.timerBtnText}>{timerRunning ? '⏸  Pause' : '▶  Start'}</Text>
              </TouchableOpacity>
            )}

            {isResting && (
              <Text style={s.restLabel}>
                {(() => {
                  if (restBeforeStart) return `Up next: ${currentEx.displayName || currentEx.name}`;
                  const entries = allSetLogs[exIdx] || [];
                  const done = entries.filter((e: any) => e.completed).length;
                  const total = entries.length;
                  if (done >= total) return `Next: ${exerciseList[exIdx + 1]?.displayName || exerciseList[exIdx + 1]?.name || 'Done'}`;
                  // Unilateral rows are "Set N — Side"; a plain row count would read "Set 3 of 6".
                  if (currentEx.sides) return `${entries.find((e: any) => !e.completed)?.label} up next`;
                  return `Set ${done + 1} of ${total} up next`;
                })()}
              </Text>
            )}
          </View>
        ) : (
          /* Set logger */
          <View style={s.setLogBlock}>
            <Text style={s.setLogTitle}>
              Log your sets{currentEx.sides ? ' — alternating sides' : ''}
            </Text>
            <View style={s.setHeader}>
              <Text style={[s.setHeaderText, { flex: 1.6 }]}>Set</Text>
              <Text style={[s.setHeaderText, { flex: 1 }]}>Reps</Text>
              <Text style={[s.setHeaderText, { flex: 1 }]}>lbs</Text>
              <Text style={[s.setHeaderText, { width: 44 }]}>✓</Text>
            </View>
            {setEntries.map((entry: any, i: number) => (
              <View key={i} style={[s.setRow, entry.completed && s.setRowDone]}>
                <Text style={[s.setLabel, { flex: 1.6 }]}>{entry.label}{entry.skipped ? ' (skipped)' : ''}</Text>
                <TextInput
                  style={[s.setInput, { flex: 1 }]}
                  value={entry.skipped ? '—' : String(entry.reps)}
                  editable={!entry.skipped}
                  onChangeText={v => updateSetEntry(i, 'reps', parseInt(v) || 0)}
                  keyboardType="number-pad"
                  selectTextOnFocus
                />
                <TextInput
                  style={[s.setInput, { flex: 1, marginLeft: 8 }]}
                  value={entry.skipped ? '—' : (entry.weight > 0 ? String(entry.weight) : '')}
                  editable={!entry.skipped}
                  placeholder="BW"
                  placeholderTextColor={C.textDim}
                  onChangeText={v => updateSetEntry(i, 'weight', parseInt(v) || 0)}
                  keyboardType="number-pad"
                  selectTextOnFocus
                />
                <TouchableOpacity
                  style={[s.setCheckBtn, { width: 44 }, entry.completed && { backgroundColor: entry.skipped ? C.textDim : C.success, borderColor: entry.skipped ? C.textDim : C.success }]}
                  onPress={() => toggleSetComplete(i)}
                >
                  <Text style={[s.setCheckText, entry.completed && { color: C.bg }]}>{entry.completed ? '✓' : '○'}</Text>
                </TouchableOpacity>
              </View>
            ))}
            {/* Rest indicator */}
            {currentEx.restAfter > 0 && (
              <View style={s.restHint}>
                <Text style={s.restHintText}>Rest between sets: {currentEx.restAfter}s — starts automatically when you check off a set</Text>
              </View>
            )}
          </View>
        )}
        <View style={{ height: 120 }} />
      </ScrollView>

      {/* Controls */}
      {isResting ? (
        <View style={s.controls}>
          <TouchableOpacity style={[s.nextBtn, { backgroundColor: C.rest, flex: 1 }]} onPress={skipRest}>
            <Text style={s.nextBtnText}>Skip Rest ▶</Text>
          </TouchableOpacity>
        </View>
      ) : (
        // Skip controls live here, in one-handed thumb reach mid-set.
        <View style={s.controls}>
          {!isBlock && (
            <TouchableOpacity style={s.swapBtn} onPress={() => setShowSwap(true)}>
              <Text style={s.swapBtnText}>⟳  Swap</Text>
            </TouchableOpacity>
          )}
          {currentEx.type === 'sets' && setEntries.some((e: any) => !e.completed) && (
            <TouchableOpacity
              style={s.skipBtn}
              onPress={() => skipSet(setEntries.findIndex((e: any) => !e.completed))}
            >
              <Text style={s.skipBtnText} numberOfLines={1} adjustsFontSizeToFit>Skip set ▶</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={s.skipBtn} onPress={skipExercise}>
            <Text style={s.skipBtnText} numberOfLines={1} adjustsFontSizeToFit>Skip exercise ▶▶</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Block result */}
      <Modal visible={!!pendingResult} transparent animationType="slide" onRequestClose={saveBlockResult}>
        <View style={s.modalOverlay}>
          <View style={s.modalSheet}>
            <Text style={s.modalTitle}>{pendingResult ? BLOCK_LABEL[pendingResult.kind] : ''} result</Text>
            <Text style={s.modalSubtitle}>{pendingResult?.label}</Text>
            {pendingResult && (
              <Text style={s.resultBig}>
                {formatBlockResult(pendingResult.kind === 'amrap'
                  ? { ...pendingResult, extraReps: parseInt(extraRepsInput, 10) || 0 }
                  : pendingResult)}
              </Text>
            )}
            {pendingResult?.kind === 'amrap' && (
              <View style={s.extraRow}>
                <Text style={s.voiceLabelish}>Extra reps into the next round</Text>
                <TouchableOpacity style={s.stepBtn} onPress={() => setExtraRepsInput(v => String(Math.max(0, (parseInt(v, 10) || 0) - 1)))}>
                  <Text style={s.stepBtnText}>−</Text>
                </TouchableOpacity>
                <TextInput
                  style={[s.setInput, { width: 56 }]}
                  value={extraRepsInput}
                  onChangeText={setExtraRepsInput}
                  keyboardType="number-pad"
                  selectTextOnFocus
                />
                <TouchableOpacity style={s.stepBtn} onPress={() => setExtraRepsInput(v => String((parseInt(v, 10) || 0) + 1))}>
                  <Text style={s.stepBtnText}>+</Text>
                </TouchableOpacity>
              </View>
            )}
            {blockHistory.length > 0 && pendingResult && (
              <Text style={s.modalSubtitle}>
                Last time: {formatBlockResult(blockHistory[blockHistory.length - 1].result)}
              </Text>
            )}
            <TouchableOpacity style={[s.nextBtn, { backgroundColor: C.lime, flex: 0, marginTop: 8 }]} onPress={saveBlockResult}>
              <Text style={s.nextBtnText}>Save & Continue ▶</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Swap modal */}
      <Modal visible={showSwap} transparent animationType="slide" onRequestClose={() => setShowSwap(false)}>
        <View style={s.modalOverlay}>
          <View style={s.modalSheet}>
            <Text style={s.modalTitle}>Substitute Exercise</Text>
            <Text style={s.modalSubtitle}>Replacing: {currentEx.displayName || currentEx.name}</Text>
            <ScrollView>
              {getSubs(currentEx.name).map((sub: any, i: number) => (
                <TouchableOpacity key={i} style={s.subOption} onPress={() => doSwap(sub)}>
                  <Text style={s.subName}>{sub.name}</Text>
                  <Text style={s.subCue} numberOfLines={2}>{sub.cue}</Text>
                  <Text style={s.subMeta}>
                    {sub.type === 'sets' ? `${sub.sets} × ${sub.reps} reps` : `${Math.floor((sub.duration||0)/60)}:${String((sub.duration||0)%60).padStart(2,'0')}`}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <TouchableOpacity style={s.modalCancel} onPress={() => setShowSwap(false)}>
              <Text style={s.modalCancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12 },
  backBtn: { fontSize: 14, color: C.textMid, fontWeight: '500' },
  headerTitle: { fontSize: 15, fontWeight: '600', color: C.text, flex: 1, textAlign: 'center', marginHorizontal: 8 },
  elapsedText: { fontSize: 13, color: C.textDim, minWidth: 40, textAlign: 'right' },
  progressWrap: { height: 3, backgroundColor: C.elevated, marginHorizontal: 16 },
  progressFill: { height: 3, borderRadius: 2 },
  progressText: { fontSize: 11, color: C.textDim, paddingHorizontal: 16, paddingTop: 4, marginBottom: 4 },
  scroll: { flex: 1, paddingHorizontal: 16 },
  section: { marginBottom: 20 },
  sectionLabel: { fontSize: 10, fontWeight: '700', color: C.textMid, letterSpacing: 1.2, marginBottom: 8, marginTop: 8 },
  exRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, backgroundColor: C.card, borderRadius: 12, marginBottom: 6, borderWidth: 1, borderColor: C.border },
  exRowCurrent: { borderColor: C.lime + '88', backgroundColor: '#151a0a' },
  exRowDone: { opacity: 0.4 },
  exDot: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  exDotText: { fontSize: 11, fontWeight: '700' },
  exRowName: { fontSize: 14, fontWeight: '600', color: C.text, marginBottom: 3 },
  exRowMeta: { fontSize: 12, color: C.textMid },
  currentTag: { fontSize: 11, fontWeight: '700', color: C.lime },
  phaseBadge: { alignSelf: 'flex-start', borderRadius: 6, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 4, marginTop: 16, marginBottom: 8 },
  phaseBadgeText: { fontSize: 11, fontWeight: '600', letterSpacing: 0.5 },
  exName: { fontSize: 28, fontWeight: '700', color: C.text, lineHeight: 34, marginBottom: 10 },
  cueBox: { backgroundColor: C.card, borderRadius: 10, padding: 14, borderLeftWidth: 3, borderLeftColor: C.lime + '66', marginBottom: 14 },
  cueText: { fontSize: 14, color: C.textMid, lineHeight: 22 },
  timerBlock: { alignItems: 'center', paddingVertical: 24 },
  intervalRow: { flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 12 },
  intervalPill: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 999 },
  intervalPillText: { fontSize: 12, fontWeight: '700', letterSpacing: 0.8 },
  intervalCount: { fontSize: 20, fontWeight: '700', color: C.text },
  timerNum: { fontSize: 88, fontWeight: '700', color: C.text, letterSpacing: -4 },
  timerLabel: { fontSize: 12, color: C.textMid, marginBottom: 20, letterSpacing: 1 },
  timerBtn: { paddingHorizontal: 44, paddingVertical: 14, borderRadius: 999 },
  timerBtnText: { fontSize: 16, fontWeight: '700', color: C.bg },
  restLabel: { fontSize: 13, color: C.rest, marginTop: 12 },
  setLogBlock: { backgroundColor: C.card, borderRadius: 14, padding: 14, borderWidth: 1, borderColor: C.border },
  setLogTitle: { fontSize: 13, fontWeight: '600', color: C.textMid, marginBottom: 10 },
  setHeader: { flexDirection: 'row', marginBottom: 6, alignItems: 'center' },
  setHeaderText: { fontSize: 11, color: C.textDim, fontWeight: '600' },
  setRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, borderTopWidth: 1, borderTopColor: C.elevated },
  setRowDone: { opacity: 0.45 },
  setLabel: { fontSize: 12, color: C.textMid, fontWeight: '600' },
  setInput: { backgroundColor: C.elevated, borderRadius: 8, padding: 8, fontSize: 16, fontWeight: '600', color: C.text, textAlign: 'center', borderWidth: 1, borderColor: C.border },
  setCheckBtn: { alignItems: 'center', justifyContent: 'center', height: 36, borderRadius: 8, borderWidth: 1, borderColor: C.borderLight },
  setCheckText: { fontSize: 16, color: C.textDim },
  restHint: { marginTop: 10, padding: 10, backgroundColor: C.rest + '15', borderRadius: 8, borderWidth: 1, borderColor: C.rest + '33' },
  restHintText: { fontSize: 12, color: C.rest },
  controls: { flexDirection: 'row', gap: 10, padding: 16, borderTopWidth: 1, borderTopColor: C.elevated },
  swapBtn: { flex: 1, minHeight: 48, padding: 14, borderRadius: 10, borderWidth: 1, borderColor: C.borderLight, alignItems: 'center', justifyContent: 'center' },
  swapBtnText: { fontSize: 14, color: C.textMid, fontWeight: '600' },
  skipBtn: { flex: 1, minHeight: 48, paddingVertical: 14, paddingHorizontal: 8, borderRadius: 10, borderWidth: 1, borderColor: C.textDim, backgroundColor: C.elevated, alignItems: 'center', justifyContent: 'center' },
  skipBtnText: { fontSize: 14, color: C.text, fontWeight: '700' },
  nextBtn: { flex: 2, padding: 14, borderRadius: 10, alignItems: 'center' },
  nextBtnText: { fontSize: 15, fontWeight: '700', color: C.bg },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.8)', justifyContent: 'flex-end' },
  modalSheet: { backgroundColor: C.card, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 24, maxHeight: '75%' },
  modalTitle: { fontSize: 18, fontWeight: '700', color: C.text, marginBottom: 4 },
  modalSubtitle: { fontSize: 13, color: C.textMid, marginBottom: 16 },
  subOption: { backgroundColor: C.elevated, borderRadius: 10, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: C.border },
  subName: { fontSize: 15, fontWeight: '700', color: C.text, marginBottom: 4 },
  subCue: { fontSize: 12, color: C.textMid, lineHeight: 18, marginBottom: 6 },
  subMeta: { fontSize: 11, color: C.lime, fontWeight: '600' },
  blockBar: { height: 6, alignSelf: 'stretch', backgroundColor: C.elevated, borderRadius: 3, marginTop: 4, overflow: 'hidden' },
  blockBarFill: { height: 6, backgroundColor: C.block, borderRadius: 3 },
  blockSub: { fontSize: 13, color: C.textMid, marginTop: 8, fontWeight: '600' },
  blockNow: { backgroundColor: C.block + '18', borderColor: C.block + '66', borderWidth: 1, borderRadius: 14, padding: 16, marginBottom: 12 },
  blockNowLabel: { fontSize: 10, fontWeight: '800', color: C.block, letterSpacing: 1.2, marginBottom: 4 },
  blockNowName: { fontSize: 24, fontWeight: '800', color: C.text },
  blockNowMeta: { fontSize: 16, fontWeight: '700', color: C.block, marginTop: 2 },
  blockNext: { fontSize: 12, color: C.textMid, marginTop: 10 },
  roundBox: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: C.card, borderRadius: 14, padding: 14, borderWidth: 1, borderColor: C.border, marginBottom: 12 },
  roundNum: { fontSize: 44, fontWeight: '800', color: C.text },
  roundMinus: { width: 52, height: 64, borderRadius: 12, borderWidth: 1, borderColor: C.borderLight, alignItems: 'center', justifyContent: 'center' },
  roundMinusText: { fontSize: 28, color: C.textMid, fontWeight: '700' },
  roundPlus: { height: 64, paddingHorizontal: 18, borderRadius: 12, backgroundColor: C.block, alignItems: 'center', justifyContent: 'center' },
  roundPlusText: { fontSize: 17, color: C.bg, fontWeight: '900' },
  doneBtn: { backgroundColor: C.success, borderRadius: 14, paddingVertical: 18, alignItems: 'center', marginBottom: 12 },
  doneBtnText: { fontSize: 17, fontWeight: '900', color: C.bg },
  mvName: { flex: 1, fontSize: 14, fontWeight: '600', color: C.textMid },
  mvMeta: { fontSize: 13, color: C.textMid, fontWeight: '600' },
  resultBig: { fontSize: 34, fontWeight: '800', color: C.lime, marginVertical: 12 },
  extraRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 },
  voiceLabelish: { flex: 1, fontSize: 13, color: C.textMid },
  stepBtn: { width: 40, height: 40, borderRadius: 8, borderWidth: 1, borderColor: C.borderLight, alignItems: 'center', justifyContent: 'center' },
  stepBtnText: { fontSize: 20, color: C.text, fontWeight: '700' },
  modalCancel: { padding: 14, alignItems: 'center', marginTop: 4 },
  modalCancelText: { fontSize: 15, color: C.textMid },
});
