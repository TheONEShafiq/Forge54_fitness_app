// Program generator — builds a user's training plan from their profile,
// equipment, program length and session length. Pure TypeScript (no React, no
// storage) so it runs in the app and in plain Node tests
// (node --experimental-strip-types scripts/testPlanGenerator.ts).
//
// Output uses the same workout shape as workouts.json, so the player, logging,
// timed blocks (EMOM / AMRAP / For Time) and Progress work unchanged.
// Persistence and "when to rebuild" live in src/store/planStore.ts.

import type { WorkoutType } from '../store/settingsStore';

// ── Gear ──────────────────────────────────────────────────────────────────────
// Free-text equipment ("35lb KB", "Pull-Up Bar") parsed into what the catalog needs.
export interface Gear {
  db: number[]; kb: number[]; sandbag: number[];
  vest: boolean; bench: boolean; pullup: boolean; trx: boolean; bands: boolean;
  rope: boolean; rower: boolean; bike: boolean; treadmill: boolean; box: boolean;
  bag: boolean; ruck: boolean;
  // Outdoor running: no machine, just shoes and a route.
  run: boolean;
}
type GearFlag = Exclude<keyof Gear, 'db' | 'kb' | 'sandbag'>;

export function noGear(): Gear {
  return {
    db: [], kb: [], sandbag: [], vest: false, bench: false, pullup: false, trx: false, bands: false,
    rope: false, rower: false, bike: false, treadmill: false, box: false, bag: false, ruck: false,
    run: false,
  };
}

// Implements listed without a weight ("Dumbbells") get a sensible pair.
const DEFAULT_WEIGHTS = { db: [15, 25], kb: [25, 35], sandbag: [40] };

export function parseEquipment(items: string[]): Gear {
  const g = noGear();
  const add = (list: number[], text: string, fallback: number[]) => {
    const m = text.match(/(\d+(?:\.\d+)?)\s*(?:lb|lbs|#|pound)?/i);
    for (const w of m ? [Math.round(parseFloat(m[1]))] : fallback) if (!list.includes(w)) list.push(w);
  };
  for (const raw of items) {
    const t = raw.toLowerCase();
    if (/sand\s*bag/.test(t)) add(g.sandbag, t, DEFAULT_WEIGHTS.sandbag);
    else if (/\bdbs?\b|dumbbell/.test(t)) add(g.db, t, DEFAULT_WEIGHTS.db);
    else if (/\bkbs?\b|kettlebell/.test(t)) add(g.kb, t, DEFAULT_WEIGHTS.kb);
    else if (/vest/.test(t)) g.vest = true;
    else if (/bench/.test(t)) g.bench = true;
    else if (/pull-?\s?up|chin-?\s?up/.test(t)) g.pullup = true;
    else if (/trx|suspension/.test(t)) g.trx = true;
    else if (/band/.test(t)) g.bands = true;
    else if (/jump\s*rope|skipping/.test(t)) g.rope = true;
    else if (/row(ing|er)/.test(t)) g.rower = true;
    else if (/bike|cycle|spin/.test(t)) g.bike = true;
    else if (/treadmill/.test(t)) g.treadmill = true;
    // After "treadmill": "Running (outdoors)", "Running shoes", "Jogging".
    else if (/\brun(ning|s)?\b|\bjog/.test(t)) g.run = true;
    // Before "box": "kickboxing bag" is a bag, not a plyo box.
    else if (/punch|boxing|heavy bag/.test(t)) g.bag = true;
    else if (/\bbox\b|plyo|step/.test(t)) g.box = true;
    else if (/ruck|backpack/.test(t)) g.ruck = true;
  }
  g.db.sort((a, b) => a - b);
  g.kb.sort((a, b) => a - b);
  g.sandbag.sort((a, b) => a - b);
  return g;
}

// ── Travel gear ───────────────────────────────────────────────────────────────
// Mirrors travelLibrary's setups: a hotel gym is assumed to have a dumbbell
// rack, a bench and a treadmill or bike; a room has only what was packed.
export type TravelSetup = 'gym' | 'room' | 'bodyweight';
export type TravelGear = 'bands' | 'trx' | 'jumprope';

export function travelGear(setup: TravelSetup, packed: TravelGear[]): Gear {
  const g = noGear();
  if (setup === 'bodyweight') return g;
  if (packed.includes('bands')) g.bands = true;
  if (packed.includes('trx')) g.trx = true;
  if (packed.includes('jumprope')) g.rope = true;
  if (setup === 'gym') {
    g.db = [10, 15, 20, 25, 30, 35, 40, 45, 50];
    g.bench = true;
    g.treadmill = true;
    g.bike = true;
  }
  return g;
}

// ── Exercise catalog ──────────────────────────────────────────────────────────
type Pattern = 'squat' | 'hinge' | 'lunge' | 'push' | 'pull' | 'core' | 'carry' | 'power' | 'conditioning' | 'balance' | 'arms';
type Load = 'db' | 'kb' | 'sandbag' | 'vest';
type Role = 'heavy' | 'medium' | 'light';

interface CatalogEx {
  name: string;
  pattern: Pattern;
  kind: 'sets' | 'time';
  load?: Load[];          // any one of these implements (first available wins)
  role?: Role;            // which weight to pick from the user's set
  needs?: GearFlag[];     // all required
  sides?: boolean;        // authored as (Right)/(Left) pairs
  plane?: 'v';            // vertical (overhead) press; other pushes are horizontal
  impact?: boolean;       // jumping — left out for 60+ unless nothing else fits
  reps?: number;          // strength reps (foundation)
  blockReps?: number;     // reps inside an EMOM / AMRAP / For Time
  seconds?: number;       // time exercises
  cue: string;
}

const CATALOG: CatalogEx[] = [
  // Squat
  { name: 'KB Goblet Squat', pattern: 'squat', kind: 'sets', load: ['kb'], role: 'heavy', reps: 10, blockReps: 12, cue: 'Slow 3-second descent. Pause at the bottom. Drive knees out, chest tall.' },
  { name: 'DB Goblet Squat', pattern: 'squat', kind: 'sets', load: ['db'], role: 'heavy', reps: 10, blockReps: 12, cue: 'Hold one dumbbell at the chest. Sit between the heels. Chest tall.' },
  { name: 'DB Front Squat', pattern: 'squat', kind: 'sets', load: ['db'], role: 'medium', reps: 10, blockReps: 10, cue: 'Dumbbells on the shoulders, elbows high. Full depth, drive up.' },
  { name: 'Sandbag Front Squat', pattern: 'squat', kind: 'sets', load: ['sandbag'], role: 'heavy', reps: 8, blockReps: 10, cue: 'Bag hugged high on the chest. Brace hard. Knees out.' },
  { name: 'Weighted Vest Squat', pattern: 'squat', kind: 'sets', load: ['vest'], reps: 15, blockReps: 15, cue: 'Vest snug. Hips below knees. Stand tall and squeeze.' },
  { name: 'Air Squat', pattern: 'squat', kind: 'sets', reps: 20, blockReps: 15, cue: 'Hip crease below the knee. Heels down. Stand all the way up.' },
  { name: 'Tempo Squat', pattern: 'squat', kind: 'sets', reps: 12, blockReps: 10, cue: '3 seconds down, 1-second pause, drive up. Makes bodyweight hard.' },
  { name: 'Wall Sit', pattern: 'squat', kind: 'time', seconds: 45, cue: 'Thighs parallel, back flat on the wall. Breathe through it.' },
  // Hinge
  { name: 'KB Deadlift', pattern: 'hinge', kind: 'sets', load: ['kb'], role: 'heavy', reps: 10, blockReps: 12, cue: 'Hips back, flat back. Push the floor away. Squeeze glutes at the top.' },
  { name: 'DB Romanian Deadlift', pattern: 'hinge', kind: 'sets', load: ['db'], role: 'heavy', reps: 10, blockReps: 12, cue: 'Soft knees, hinge until you feel the hamstrings. Dumbbells close to the legs.' },
  { name: 'Single-Leg DB Romanian Deadlift', pattern: 'hinge', kind: 'sets', load: ['db', 'kb'], role: 'medium', sides: true, reps: 8, cue: 'Hinge from the hip, back leg long. Control the lowering. Hips square.' },
  { name: 'Sandbag Deadlift', pattern: 'hinge', kind: 'sets', load: ['sandbag'], role: 'heavy', reps: 10, blockReps: 10, cue: 'Bag between the feet. Flat back, stand tall, squeeze.' },
  { name: 'Band Good Morning', pattern: 'hinge', kind: 'sets', needs: ['bands'], reps: 15, blockReps: 15, cue: 'Band under the feet, behind the neck. Hinge, flat back, stand tall.' },
  { name: 'Glute Bridge', pattern: 'hinge', kind: 'sets', reps: 15, blockReps: 15, cue: 'Drive through the heels. 2-second squeeze at the top.' },
  { name: 'Single-Leg Glute Bridge', pattern: 'hinge', kind: 'sets', sides: true, reps: 12, cue: 'One foot planted, other knee to chest. Hips level as you drive up.' },
  // Lunge
  { name: 'DB Reverse Lunge', pattern: 'lunge', kind: 'sets', load: ['db'], role: 'medium', sides: true, reps: 8, cue: 'Step back, back knee to the floor. Front shin vertical.' },
  { name: 'KB Goblet Reverse Lunge', pattern: 'lunge', kind: 'sets', load: ['kb'], role: 'medium', sides: true, reps: 8, cue: 'Bell at the chest. Long step back, soft knee touch.' },
  { name: 'DB Step-Up', pattern: 'lunge', kind: 'sets', load: ['db'], role: 'light', needs: ['box'], sides: true, reps: 10, cue: 'Whole foot on the box. Drive through the heel, no push off the back leg.' },
  { name: 'Box Step-Up', pattern: 'lunge', kind: 'sets', needs: ['box'], sides: true, reps: 12, cue: 'Drive through the top foot. Stand tall at the top. Control down.' },
  { name: 'TRX Split Squat', pattern: 'lunge', kind: 'sets', needs: ['trx'], sides: true, reps: 10, cue: 'Rear foot in the strap. Knee tracks over the toe. Full depth.' },
  { name: 'Bulgarian Split Squat', pattern: 'lunge', kind: 'sets', sides: true, reps: 10, cue: 'Rear foot on a bench, chair or bed. Drop straight down. Front heel planted.' },
  { name: 'Reverse Lunge', pattern: 'lunge', kind: 'sets', sides: true, reps: 12, blockReps: 10, cue: 'Long step back, back knee kisses the floor. Push through the front heel.' },
  { name: 'Lateral Lunge', pattern: 'lunge', kind: 'sets', sides: true, reps: 10, cue: 'Big step to the side, sit into that hip. Other leg straight.' },
  // Push
  { name: 'DB Bench Press', pattern: 'push', kind: 'sets', load: ['db'], role: 'heavy', needs: ['bench'], reps: 10, cue: 'Shoulder blades pinned. Lower to the chest, press up and slightly in.' },
  { name: 'DB Floor Press', pattern: 'push', kind: 'sets', load: ['db'], role: 'heavy', reps: 10, blockReps: 10, cue: 'Elbows touch the floor at 45 degrees. Pause, press.' },
  { name: 'DB Shoulder Press', pattern: 'push', plane: 'v', kind: 'sets', load: ['db'], role: 'light', reps: 10, blockReps: 10, cue: 'Ribs down, glutes tight. Press straight overhead, biceps by the ears.' },
  { name: 'KB Overhead Press', pattern: 'push', plane: 'v', kind: 'sets', load: ['kb'], role: 'light', sides: true, reps: 8, cue: 'Bell in the rack. Brace and press. Lock out with the bicep by the ear.' },
  { name: 'Band Chest Press', pattern: 'push', kind: 'sets', needs: ['bands'], reps: 15, blockReps: 15, cue: 'Band behind the back. Press forward, squeeze the chest.' },
  { name: 'Push-Up', pattern: 'push', kind: 'sets', reps: 12, blockReps: 10, cue: 'Body in one straight line. Chest to the floor, full lockout.' },
  { name: 'Incline Push-Up', pattern: 'push', kind: 'sets', reps: 15, blockReps: 12, cue: 'Hands on a bench, chair or bed. Straight line, chest to the edge.' },
  { name: 'Pike Push-Up', pattern: 'push', plane: 'v', kind: 'sets', reps: 10, blockReps: 8, cue: 'Hips high. Lower the head between the hands, press back up.' },
  { name: 'Chair Dip', pattern: 'push', kind: 'sets', reps: 12, blockReps: 10, cue: 'Hands on a sturdy chair or bench. Elbows straight back.' },
  // Pull
  { name: 'Pull-Up', pattern: 'pull', kind: 'sets', needs: ['pullup'], reps: 6, blockReps: 5, cue: 'Dead hang to chin over the bar. Use a band or jump if you need it.' },
  { name: 'TRX Row', pattern: 'pull', kind: 'sets', needs: ['trx'], reps: 12, blockReps: 10, cue: 'Body straight. Pull chest to the handles, squeeze shoulder blades.' },
  { name: 'Single-Arm DB Row', pattern: 'pull', kind: 'sets', load: ['db', 'kb'], role: 'heavy', sides: true, reps: 10, cue: 'Hand on a bench or knee. Pull the elbow to the hip. No twisting.' },
  { name: 'DB Bent-Over Row', pattern: 'pull', kind: 'sets', load: ['db'], role: 'medium', reps: 12, blockReps: 10, cue: 'Hinge to 45 degrees, flat back. Row to the ribs, squeeze.' },
  { name: 'Band Row', pattern: 'pull', kind: 'sets', needs: ['bands'], reps: 15, blockReps: 15, cue: 'Band anchored at chest height. Pull to the ribs, pause, control back.' },
  { name: 'Band Pull-Apart', pattern: 'pull', kind: 'sets', needs: ['bands'], reps: 20, blockReps: 15, cue: 'Arms straight. Pull the band to the chest, squeeze the blades.' },
  { name: 'Prone Y-T-W Raise', pattern: 'pull', kind: 'sets', reps: 10, cue: 'Face down. Raise arms in a Y, then T, then W. Thumbs up, slow.' },
  { name: 'Superman Hold', pattern: 'pull', kind: 'time', seconds: 30, cue: 'Face down. Lift arms, chest and legs. Squeeze the back.' },
  // Core
  { name: 'Plank', pattern: 'core', kind: 'time', seconds: 45, cue: 'Forearms down, body straight. Squeeze glutes and quads.' },
  { name: 'Side Plank', pattern: 'core', kind: 'time', sides: true, seconds: 30, cue: 'Elbow under the shoulder. Hips high, body in one line.' },
  { name: 'Dead Bug', pattern: 'core', kind: 'sets', reps: 12, blockReps: 12, cue: 'Low back pressed down. Lower opposite arm and leg slowly.' },
  { name: 'Hollow Body Hold', pattern: 'core', kind: 'time', seconds: 30, cue: 'Low back pressed down. Arms by the ears. Breathe.' },
  { name: 'Bird Dog', pattern: 'core', kind: 'sets', sides: true, reps: 10, cue: 'Opposite arm and leg long. Hips level. Pause at full reach.' },
  { name: 'Russian Twist', pattern: 'core', kind: 'sets', reps: 20, blockReps: 20, cue: '20 total. Lean back, chest tall, rotate from the ribs.' },
  { name: 'Pallof Press', pattern: 'core', kind: 'sets', needs: ['bands'], sides: true, reps: 10, cue: 'Band anchored to the side. Press out and resist the rotation.' },
  { name: 'Hanging Knee Raise', pattern: 'core', kind: 'sets', needs: ['pullup'], reps: 10, blockReps: 8, cue: 'Dead hang. Knees to chest without swinging.' },
  { name: 'KB Halo', pattern: 'core', kind: 'sets', load: ['kb'], role: 'light', reps: 10, cue: 'Circle the bell around the head. Ribs down, 5 each direction.' },
  // Carry
  { name: 'Farmer Carry', pattern: 'carry', kind: 'time', load: ['kb', 'db'], role: 'heavy', seconds: 40, cue: 'Heavy in both hands. Tall posture, short quick steps.' },
  { name: 'Suitcase Carry', pattern: 'carry', kind: 'time', load: ['kb', 'db'], role: 'heavy', sides: true, seconds: 40, cue: 'One side only. Resist leaning. Shoulders level.' },
  { name: 'Sandbag Bear-Hug Carry', pattern: 'carry', kind: 'time', load: ['sandbag'], role: 'heavy', seconds: 45, cue: 'Hug the bag high. Brace and walk.' },
  { name: 'Ruck March', pattern: 'carry', kind: 'time', needs: ['ruck'], seconds: 120, cue: 'Loaded pack, brisk walk. Tall posture.' },
  // Balance: single-leg control and getting up and down off the floor.
  { name: 'Single-Leg Balance Reach', pattern: 'balance', kind: 'time', sides: true, seconds: 30, cue: 'Stand on one leg, soft knee. Reach the other foot forward, side and back. Hips level.' },
  { name: 'Backward Walk', pattern: 'balance', kind: 'time', seconds: 40, cue: 'Walk backward, heel-toe, slow and tall. Clear space behind you.' },
  { name: 'Turkish Get-Up', pattern: 'balance', kind: 'sets', load: ['kb', 'db'], role: 'light', sides: true, reps: 2, cue: 'Eyes on the weight, arm locked. Elbow, hand, bridge, sweep the leg, stand. Reverse it slowly.' },
  { name: 'Single-Leg Box Step-Down', pattern: 'balance', kind: 'sets', needs: ['box'], sides: true, reps: 8, cue: 'Stand on the box, lower the other heel to the floor in 3 seconds. Knee tracks over the toe.' },
  // Power
  { name: 'KB Swing', pattern: 'power', kind: 'sets', load: ['kb'], role: 'medium', reps: 15, blockReps: 15, cue: 'Hike, snap the hips. Bell floats to chest height. Arms are just hooks.' },
  { name: 'DB Snatch', pattern: 'power', kind: 'sets', load: ['db'], role: 'light', sides: true, reps: 6, blockReps: 6, cue: 'Hinge, explode, punch the dumbbell overhead in one move.' },
  { name: 'DB Thruster', pattern: 'power', kind: 'sets', load: ['db'], role: 'light', reps: 10, blockReps: 10, cue: 'Front squat into a press. Use the hips to drive the weight up.' },
  { name: 'DB Push Press', pattern: 'power', kind: 'sets', load: ['db'], role: 'medium', reps: 8, blockReps: 10, cue: 'Short dip, drive with the legs, press overhead.' },
  { name: 'Sandbag Clean', pattern: 'power', kind: 'sets', load: ['sandbag'], role: 'heavy', reps: 8, blockReps: 8, cue: 'Pull from the floor, pop the hips, catch the bag at the chest.' },
  { name: 'Box Jump', pattern: 'power', kind: 'sets', needs: ['box'], impact: true, reps: 8, blockReps: 10, cue: 'Swing the arms, jump, land soft. Step down.' },
  { name: 'Jump Squat', pattern: 'power', kind: 'sets', impact: true, reps: 10, blockReps: 10, cue: 'Squat down, explode up. Land soft and go again.' },
  { name: 'Broad Jump', pattern: 'power', kind: 'sets', impact: true, reps: 6, blockReps: 6, cue: 'Swing and jump forward as far as you can. Stick the landing.' },
  { name: 'Speed Squat', pattern: 'power', kind: 'sets', reps: 20, blockReps: 20, cue: 'No jump. Fast down, fast up, full depth.' },
  // Conditioning
  { name: 'Burpee', pattern: 'conditioning', kind: 'sets', impact: true, reps: 10, blockReps: 8, cue: 'Chest to the floor, jump at the top. Step back instead of jumping if you need quiet.' },
  { name: 'Squat Thrust', pattern: 'conditioning', kind: 'sets', reps: 10, blockReps: 10, cue: 'Hands down, step or hop back to plank, back in, stand. No jump.' },
  { name: 'Mountain Climber', pattern: 'conditioning', kind: 'sets', reps: 30, blockReps: 20, cue: 'Count every leg. Hips level, drive the knees.' },
  { name: 'Jumping Jack', pattern: 'conditioning', kind: 'time', impact: true, seconds: 40, cue: 'Light on the toes. Full arm swing.' },
  { name: 'High Knees', pattern: 'conditioning', kind: 'time', impact: true, seconds: 30, cue: 'Knees to hip height. Pump the arms.' },
  { name: 'Shadow Boxing', pattern: 'conditioning', kind: 'time', seconds: 45, cue: 'Jab, cross, hook. Stay on the balls of the feet.' },
  { name: 'Bear Crawl', pattern: 'conditioning', kind: 'time', seconds: 30, cue: 'Knees an inch off the floor. Opposite hand and foot. Back flat.' },
  { name: 'Heavy Bag Rounds', pattern: 'conditioning', kind: 'time', needs: ['bag'], seconds: 60, cue: 'Combos on the bag. Breathe out on every strike.' },
  { name: 'Jump Rope', pattern: 'conditioning', kind: 'time', needs: ['rope'], seconds: 60, cue: 'Light, quick skips. Wrists turn the rope.' },
  // Not "Row Sprint": that name is a fixed interval in INTERVAL_MAP.
  { name: 'Rower Sprint', pattern: 'conditioning', kind: 'time', needs: ['rower'], seconds: 45, cue: 'Legs, then body, then arms. Hard.' },
  { name: 'Bike Sprint', pattern: 'conditioning', kind: 'time', needs: ['bike'], seconds: 45, cue: 'All out. High cadence.' },
  // v20: more core for the hybrid days' core circuit.
  { name: 'Reverse Crunch', pattern: 'core', kind: 'sets', reps: 12, blockReps: 12, cue: 'On your back, knees bent. Curl the hips off the floor, lower slowly.' },
  { name: 'Bicycle Crunch', pattern: 'core', kind: 'sets', reps: 20, blockReps: 20, cue: '20 total. Elbow toward the opposite knee, other leg long. Slow and controlled.' },
  { name: 'Plank Shoulder Tap', pattern: 'core', kind: 'sets', reps: 20, blockReps: 20, cue: '20 total. High plank, feet wide. Tap each shoulder without the hips rocking.' },
  { name: 'Weighted Dead Bug', pattern: 'core', kind: 'sets', load: ['db', 'kb'], role: 'light', reps: 10, cue: 'Hold the weight over the chest. Lower opposite leg slowly, low back stays down.' },
  // Arms: the hybrid Chest & Arms and Back & Shoulders days.
  { name: 'DB Biceps Curl', pattern: 'arms', kind: 'sets', load: ['db'], role: 'medium', reps: 12, cue: 'Elbows pinned to the sides. Curl up, 2 seconds down. No swinging.' },
  { name: 'DB Hammer Curl', pattern: 'arms', kind: 'sets', load: ['db'], role: 'medium', reps: 12, cue: 'Palms facing in. Elbows still. Squeeze at the top.' },
  { name: 'DB Overhead Triceps Extension', pattern: 'arms', kind: 'sets', load: ['db'], role: 'medium', reps: 12, cue: 'One dumbbell in both hands overhead. Lower behind the head, elbows forward. Press up.' },
  { name: 'DB Skull Crusher', pattern: 'arms', kind: 'sets', load: ['db'], role: 'medium', reps: 12, cue: 'On a bench or the floor, dumbbells over the shoulders. Bend at the elbows only, press back up.' },
  { name: 'DB Lateral Raise', pattern: 'arms', kind: 'sets', load: ['db'], role: 'light', reps: 12, cue: 'Slight bend in the elbows. Raise to shoulder height, lead with the elbows. Slow down.' },
  { name: 'Band Biceps Curl', pattern: 'arms', kind: 'sets', needs: ['bands'], reps: 15, cue: 'Stand on the band. Elbows pinned, curl up, control down.' },
  { name: 'Band Triceps Pushdown', pattern: 'arms', kind: 'sets', needs: ['bands'], reps: 15, cue: 'Band anchored high. Elbows by the ribs, push down to straight arms.' },
  { name: 'Diamond Push-Up', pattern: 'arms', kind: 'sets', reps: 10, cue: 'Hands together under the chest. Elbows back along the ribs. Knees down if needed.' },
];

// Cardio machines in order of preference, with their steady and interval names.
// Run comes before bike so runs and rows carry the distance work.
const CARDIO_MODES: { needs: GearFlag | null; steady: string; hard: string; easy: string; label: string }[] = [
  { needs: 'rower', steady: 'Steady Row', hard: 'Row — Hard', easy: 'Easy Row', label: 'Row' },
  { needs: 'treadmill', steady: 'Steady Run', hard: 'Run — Hard', easy: 'Easy Run', label: 'Run' },
  // Outdoors: same names and label as the treadmill, used when there isn't one.
  { needs: 'run', steady: 'Steady Run', hard: 'Run — Hard', easy: 'Easy Run', label: 'Run' },
  { needs: 'bike', steady: 'Steady Bike', hard: 'Bike — Hard', easy: 'Easy Bike', label: 'Bike' },
  { needs: 'ruck', steady: 'Ruck Walk', hard: 'Ruck — Fast', easy: 'Ruck Walk', label: 'Ruck' },
  { needs: 'rope', steady: 'Jump Rope Steady', hard: 'Jump Rope — Fast', easy: 'Jump Rope Easy', label: 'Jump Rope' },
  { needs: null, steady: 'Low-Impact Cardio Flow', hard: 'Fast Feet', easy: 'March in Place', label: 'Bodyweight' },
];

// ── Inputs & output ───────────────────────────────────────────────────────────
export interface PlanInputs {
  age: number | null;
  workoutTypes: WorkoutType[];
  sessionMinutes: number;
  programLengthWeeks: number;
  gear: Gear;
}

export const DEFAULT_SESSION_MINUTES = 35;
export const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

export type Phase = 'foundation' | 'load' | 'peak' | 'deload';

export interface PlanWeek {
  week: number;
  label: string;
  phase: Phase;
  progressionNote: string;
  workouts: any[];
}

// Bumped when the generator's output changes in a way existing plans should
// pick up (planStore upgrades them in place). 16: region-based warm-up and
// cool-down, week-to-week rotation of benchmark-style and cardio days.
// 17: rotating mixed template (functional day, Zone 2, 4x4), fixed anchor
// lifts with weekly accessory rotation, balance moves.
// 19: peak week keeps core, balance and one-arm overhead moves at load-week weight.
// 20: hybrid style; warm-ups and cool-downs avoid the last few workouts' picks;
// more core, arm and warm-up moves in the catalog.
// 21: outdoor running; cardio days rotate machines by day; run / row distance
// repeats; cardio + weights HIIT blocks; short hybrid sessions fit.
export const GENERATOR_VERSION = 21;

export interface Plan {
  id: string;
  version?: number;
  createdAt: string | null;
  // Fingerprint of the inputs it was built from; null for the authored program.
  inputsKey: string | null;
  weeks: PlanWeek[];
}

// Stable string of everything that changes the plan. A stored plan whose key
// no longer matches the user's settings is out of date.
export function planInputsKey(i: PlanInputs): string {
  const g = i.gear;
  const flags = (Object.keys(g) as (keyof Gear)[]).filter(k => !Array.isArray(g[k]) && g[k]).sort();
  return JSON.stringify({
    a: i.age ?? null,
    t: [...i.workoutTypes].sort(),
    m: i.sessionMinutes,
    w: i.programLengthWeeks,
    g: { db: g.db, kb: g.kb, sb: g.sandbag, f: flags },
  });
}

// ── Seeded randomness ─────────────────────────────────────────────────────────
// Same seed + same inputs = same plan; a rebuild uses a new seed for variety.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

// ── Phases ────────────────────────────────────────────────────────────────────
const PHASE_LABEL: Record<Phase, string> = { foundation: 'Foundation', load: 'Load', peak: 'Peak', deload: 'Deload' };
const PHASE_NOTE: Record<Phase, string> = {
  foundation: 'Moderate effort. Own the movements before adding load.',
  load: 'More reps at the same weights — more total work.',
  peak: 'Heavier and harder. Push your numbers.',
  deload: 'Lighter week to recover. Retest the benchmark.',
};

export function phasesFor(weeks: number): Phase[] {
  if (weeks <= 4) return ['foundation', 'load', 'peak', 'deload'].slice(0, Math.max(1, weeks)) as Phase[];
  if (weeks === 5) return ['foundation', 'foundation', 'load', 'peak', 'deload'];
  return ['foundation', 'foundation', 'load', 'load', 'peak', 'deload'];
}

interface Dose { repsDelta: number; bwRepsDelta: number; weightStep: number; rest: number }
const DOSE: Record<Phase, Dose> = {
  foundation: { repsDelta: 0, bwRepsDelta: 0, weightStep: 0, rest: 45 },
  load: { repsDelta: 2, bwRepsDelta: 3, weightStep: 0, rest: 60 },
  peak: { repsDelta: -3, bwRepsDelta: 4, weightStep: 1, rest: 60 },
  deload: { repsDelta: -2, bwRepsDelta: -2, weightStep: -1, rest: 45 },
};
// Strength blocks are sized for the load/peak weeks, so those fill the
// session; foundation runs a little short and deload clearly shorter.
const BUDGET_DOSE = { sets: 4, rest: 60 };
const SET_WORK_SEC = 40;

// ── Day focuses ───────────────────────────────────────────────────────────────
type Focus =
  | 'strength-lower' | 'strength-upper' | 'strength-full'
  | 'hiit-circuit' | 'hiit-emom'
  | 'wod-amrap' | 'wod-emom' | 'wod-fortime'
  | 'cardio-steady' | 'cardio-intervals'
  | 'bw-circuit'
  // v17 "mixed" program: two full-body strength days, a power / carry /
  // balance day, Zone 2 and 4x4 intervals.
  | 'strength-a' | 'strength-b' | 'functional' | 'cardio-vo2'
  // v20 "hybrid" program: warm-up, a muscle-focus block, a HIIT block, core,
  // cool-down — three days a week, with two cardio days between.
  | 'hybrid-legs' | 'hybrid-push' | 'hybrid-pull';

const FOCUS_QUEUE: Record<WorkoutType, Focus[]> = {
  strength: ['strength-lower', 'strength-upper', 'strength-full'],
  hiit: ['hiit-circuit', 'hiit-emom'],
  crossfit: ['wod-amrap', 'wod-emom', 'wod-fortime'],
  cardio: ['cardio-steady', 'cardio-intervals'],
  bodyweight: ['bw-circuit', 'wod-amrap', 'hiit-circuit'],
  mixed: ['strength-lower', 'wod-emom', 'cardio-intervals', 'strength-upper', 'wod-amrap'],
  hybrid: ['hybrid-legs', 'cardio-steady', 'hybrid-push', 'cardio-intervals', 'hybrid-pull'],
};

// One focus per training day: the chosen styles take turns, each cycling
// through its own focuses, so "strength + cardio" alternates the two. A focus
// another style already put in the week is skipped while that style has
// something else to offer ("mixed" + "strength" shouldn't give two leg days).
export function weekFocuses(types: WorkoutType[]): Focus[] {
  const list: WorkoutType[] = types.length ? types : ['mixed'];
  const next: Partial<Record<WorkoutType, number>> = {};
  const week: Focus[] = [];
  for (let i = 0; i < DAYS.length; i++) {
    const t = list[i % list.length];
    const q = FOCUS_QUEUE[t];
    let n = next[t] ?? 0;
    for (let tries = 0; tries < q.length && week.includes(q[n % q.length]); tries++) n++;
    week.push(q[n % q.length]);
    next[t] = n + 1;
  }
  return week;
}

const FOCUS_TYPE: Record<Focus, string> = {
  'strength-lower': 'strength', 'strength-upper': 'strength', 'strength-full': 'strength',
  'hiit-circuit': 'athletic', 'hiit-emom': 'athletic',
  'wod-amrap': 'power', 'wod-emom': 'power', 'wod-fortime': 'power',
  'cardio-steady': 'cardio', 'cardio-intervals': 'cardio',
  'bw-circuit': 'strength',
  'strength-a': 'strength', 'strength-b': 'strength', 'functional': 'athletic', 'cardio-vo2': 'cardio',
  'hybrid-legs': 'athletic', 'hybrid-push': 'athletic', 'hybrid-pull': 'athletic',
};

// Mixed (the default style) gets a rotating 4-week template instead of the
// same five days every week. Each week has two full-body strength days, one
// functional day (power, carries, balance, short finisher), Zone 2, and one
// hard day that alternates between a benchmark-style block and 4x4 intervals.
// Hard days aren't stacked, and the benchmark AMRAP opens week 1 and closes
// the last week as the retest.
const MIXED_WEEKS: Focus[][] = [
  ['strength-a', 'cardio-steady', 'wod-amrap', 'strength-b', 'functional'],
  ['strength-b', 'cardio-vo2', 'strength-a', 'cardio-steady', 'functional'],
  ['strength-a', 'wod-fortime', 'cardio-steady', 'functional', 'strength-b'],
  ['strength-b', 'cardio-steady', 'functional', 'strength-a', 'wod-amrap'],
];

function usesMixedTemplate(types: WorkoutType[]): boolean {
  return types.length === 0 || (types.length === 1 && types[0] === 'mixed');
}

// Hybrid (fat loss, conditioning and functional strength): the three hybrid
// days keep their slots so the week has a rhythm, and every one of them gets
// its HIIT block and core circuit. Tuesday is Zone 2 (aerobic base, easy to
// recover from); Thursday alternates shorter intervals and 4x4. The last week
// (deload) keeps Thursday easy too.
const HYBRID_WEEKS: Focus[][] = [
  ['hybrid-legs', 'cardio-steady', 'hybrid-push', 'cardio-intervals', 'hybrid-pull'],
  ['hybrid-legs', 'cardio-steady', 'hybrid-push', 'cardio-vo2', 'hybrid-pull'],
];
const HYBRID_LAST: Focus[] = ['hybrid-legs', 'cardio-steady', 'hybrid-push', 'cardio-steady', 'hybrid-pull'];

function usesHybridTemplate(types: WorkoutType[]): boolean {
  return types.length === 1 && types[0] === 'hybrid';
}

// The day focuses for week `wi` (0-based) of an `n`-week plan.
export function focusesForWeek(types: WorkoutType[], wi: number, n: number): Focus[] {
  if (usesHybridTemplate(types)) return n > 1 && wi === n - 1 ? HYBRID_LAST : HYBRID_WEEKS[wi % 2];
  if (!usesMixedTemplate(types)) return weekFocuses(types);
  return MIXED_WEEKS[wi === n - 1 ? 3 : wi % 3];
}

// ── Exercise selection ────────────────────────────────────────────────────────
interface Ctx {
  seed: number;
  gear: Gear;
  lowImpact: boolean;
  // Raise power and block weights to a working load (see LOAD_FLOOR). Off for
  // travel and 60+, which keep their v17 weights.
  floors: boolean;
  rand: () => number;
  // Shuffled order per pattern, fixed for the whole plan so weeks line up.
  order: Map<Pattern, CatalogEx[]>;
  // Warm-up drills and stretches of the last few workouts, newest last, so the
  // next one leans on different ones.
  recent: string[][];
}

function loadAvailable(ex: CatalogEx, g: Gear): Load | null {
  if (!ex.load) return null;
  for (const l of ex.load) {
    if (l === 'vest' ? g.vest : g[l].length > 0) return l;
  }
  return null;
}

function fits(ex: CatalogEx, ctx: Ctx): boolean {
  if (ex.load && !loadAvailable(ex, ctx.gear)) return false;
  return (ex.needs ?? []).every(n => ctx.gear[n]);
}

function shuffled<T>(xs: T[], rand: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Loaded and gear-specific moves first (they're why you own the gear), then
// bodyweight; impact moves last for 60+. Ties are shuffled per plan.
function buildOrder(ctx: Omit<Ctx, 'order' | 'recent'>): Map<Pattern, CatalogEx[]> {
  const order = new Map<Pattern, CatalogEx[]>();
  const c = { ...ctx, order, recent: [] } as Ctx;
  const score = (ex: CatalogEx) => (ex.load ? 0 : ex.needs?.length ? 1 : 2) + (ctx.lowImpact && ex.impact ? 10 : 0);
  for (const pattern of new Set(CATALOG.map(e => e.pattern))) {
    const options = shuffled(CATALOG.filter(e => e.pattern === pattern && fits(e, c)), ctx.rand);
    options.sort((a, b) => score(a) - score(b));
    order.set(pattern, options);
  }
  return order;
}

// `loaded`: only moves that take an implement the user owns (not a vest).
interface PickOpts { kind?: 'sets' | 'time'; noSides?: boolean; bodyweight?: boolean; heaviest?: boolean; loaded?: boolean }

// A pattern, or a press restricted to one plane.
type Slot = Pattern | 'push-h' | 'push-v';

// The `variant`-th suitable option for a pattern, skipping moves already in
// this workout. Variant 0 and 1 give the A/B weeks their different exercises.
function pick(ctx: Ctx, slot: Slot, used: Set<string>, variant = 0, o: PickOpts = {}): CatalogEx | null {
  const pattern: Pattern = slot === 'push-h' || slot === 'push-v' ? 'push' : slot;
  const plane = slot === 'push-v' ? 'v' : slot === 'push-h' ? undefined : null;
  const options = (ctx.order.get(pattern) ?? []).filter(e =>
    !used.has(e.name) &&
    (plane === null || e.plane === plane) &&
    (!o.kind || e.kind === o.kind) &&
    (!o.noSides || !e.sides) &&
    (!o.bodyweight || (!e.load && !e.needs?.length)) &&
    (!o.loaded || (loadAvailable(e, ctx.gear) ?? 'vest') !== 'vest'));
  if (!options.length) return null;
  // 60+: later variants must not wander into the jumping moves sorted last.
  const calm = ctx.lowImpact ? options.filter(e => !e.impact) : options;
  const pool = calm.length ? calm : options;
  // Anchor lifts take the heaviest load the user owns (a 50lb kettlebell
  // over a 25lb dumbbell); ties keep the plan's order.
  const ex = o.heaviest
    ? pool.reduce((best, e) => weightFor(e, ctx.gear, 0) > weightFor(best, ctx.gear, 0) ? e : best, pool[0])
    : pool[variant % pool.length];
  used.add(ex.name);
  return ex;
}

// Power lifts and block movements need a load that actually works an adult.
// A home rack is bunched at the light end (5, 8, 10, 15, 20, 25), so a pick
// by position gives 5–8 lb thrusters and presses. These floors are a share of
// the heaviest of that implement owned: the weight is at least the lightest
// one at or above it. Core, carry and balance moves keep their position pick
// (a 35 lb halo is not the point).
type Floor = Record<Role, number>;
const POWER_FLOOR: Floor = { light: 0.7, medium: 0.7, heavy: 0.7 };
const BLOCK_FLOOR: Floor = { light: 0.5, medium: 0.6, heavy: 0.7 };
const FLOORED = new Set<Pattern>(['squat', 'hinge', 'lunge', 'push', 'pull', 'power']);

function weightFor(ex: CatalogEx, g: Gear, step: number, floor: Floor | null = null): number {
  const l = loadAvailable(ex, g);
  if (!l || l === 'vest') return 0;
  const ws = g[l];
  // "Light" is the low end of the rack, not the very lightest pair.
  const base = ex.role === 'heavy' ? ws.length - 1 : ex.role === 'light' ? Math.round((ws.length - 1) / 4) : Math.floor((ws.length - 1) / 2);
  const w = ws[Math.max(0, Math.min(ws.length - 1, base + step))];
  if (!floor || !ex.role || !FLOORED.has(ex.pattern)) return w;
  const min = floor[ex.role] * ws[ws.length - 1];
  return Math.max(w, ws.find(x => x >= min) ?? ws[ws.length - 1]);
}

const IMPLEMENT_LABEL: Record<Exclude<Load, 'vest'>, string> = { db: 'DB', kb: 'KB', sandbag: 'Sandbag' };

const NEED_LABEL: Record<GearFlag, string> = {
  vest: 'Weighted Vest', bench: 'Bench', pullup: 'Pull-Up Bar', trx: 'TRX', bands: 'Bands',
  rope: 'Jump Rope', rower: 'Rower', bike: 'Bike', treadmill: 'Treadmill', box: 'Plyo Box',
  bag: 'Heavy Bag', ruck: 'Ruck', run: 'Running',
};

// workouts.json shape. Unilateral moves become a (Right)/(Left) pair.
function toExercises(ex: CatalogEx, rx: { sets: number; reps?: number; seconds?: number; weight: number; rest?: number }): any[] {
  const make = (name: string, rest?: number) => ex.kind === 'time'
    ? { name, type: 'time', duration: rx.seconds ?? ex.seconds ?? 30, sets: rx.sets, weight: rx.weight, ...(rest != null ? { rest } : {}), cue: ex.cue }
    : { name, type: 'sets', sets: rx.sets, reps: rx.reps ?? ex.reps ?? 10, weight: rx.weight, ...(rest != null ? { rest } : {}), cue: ex.cue };
  if (!ex.sides) return [make(ex.name, rx.rest)];
  // No rest between sides; the set's rest comes after the second side.
  return [make(`${ex.name} (Right)`, rx.rest != null ? 0 : undefined), make(`${ex.name} (Left)`, rx.rest)];
}

// ── Time budget ───────────────────────────────────────────────────────────────
export function splitSession(minutes: number) {
  const total = Math.max(10, minutes || DEFAULT_SESSION_MINUTES);
  const warmup = total <= 15 ? 3 : total <= 30 ? 5 : 6;
  const cooldown = total <= 15 ? 2 : total <= 30 ? 4 : 5;
  return { total, warmup, main: total - warmup - cooldown, cooldown };
}

// Cardio machines the user can use, best first. Plans rotate through the first
// few week to week, so a row day one week is a bike day the next.
function cardioModes(g: Gear) {
  // A treadmill and outdoor running are one "Run" mode, not two turns.
  const machines = CARDIO_MODES.filter(m => m.needs && g[m.needs] && !(m.needs === 'run' && g.treadmill));
  const main = machines.filter(m => m.needs === 'rower' || m.needs === 'bike' || m.needs === 'treadmill' || m.needs === 'run');
  if (main.length) return main;
  return machines.length ? machines : [CARDIO_MODES[CARDIO_MODES.length - 1]];
}
type CardioMode = typeof CARDIO_MODES[number];

// ── Warm-up and cool-down ─────────────────────────────────────────────────────
// Both are built from the day's main work: each movement pattern loads certain
// regions, and the drills and stretches that cover those regions win. A small
// per-week jitter swaps near-equal choices, so the same day isn't the same
// routine every week.
type Region =
  | 'quads' | 'hamstrings' | 'glutes' | 'hips' | 'adductors' | 'calves'
  | 'lowback' | 'spine' | 'chest' | 'shoulders' | 'lats' | 'upperback' | 'arms';

interface MobilityEx { impact?: boolean; name: string; regions: Region[]; seconds: number; sides?: boolean; needs?: GearFlag[]; cue: string }

// Primary region first.
const PATTERN_REGIONS: Record<Pattern, Region[]> = {
  squat: ['quads', 'glutes', 'adductors', 'hips', 'calves'],
  hinge: ['hamstrings', 'glutes', 'lowback'],
  lunge: ['hips', 'quads', 'glutes', 'adductors'],
  push: ['chest', 'shoulders', 'arms'],
  pull: ['lats', 'upperback', 'arms'],
  core: ['spine', 'lowback', 'hips'],
  carry: ['upperback', 'arms', 'hips'],
  power: ['hamstrings', 'glutes', 'hips', 'shoulders'],
  conditioning: ['calves', 'hips', 'quads', 'shoulders'],
  balance: ['hips', 'glutes', 'calves'],
  arms: ['arms', 'shoulders'],
};

const CARDIO_REGIONS: Record<string, Region[]> = {
  Row: ['lats', 'hamstrings', 'lowback', 'upperback'],
  Bike: ['quads', 'hips', 'glutes'],
  Run: ['calves', 'hamstrings', 'hips'],
  Ruck: ['calves', 'hips', 'lowback', 'upperback'],
  'Jump Rope': ['calves', 'shoulders'],
  Bodyweight: ['calves', 'hips', 'quads'],
};

// Dynamic drills, in the order they run (floor → standing).
const WARMUP_DRILLS: MobilityEx[] = [
  { name: 'Cat-Cow', regions: ['spine', 'lowback'], seconds: 45, cue: 'On all fours. Round up on the exhale, arch on the inhale. Slow.' },
  { name: 'Open Book', regions: ['spine', 'upperback', 'chest'], seconds: 45, cue: 'On your side, knees stacked. Open the top arm across and follow it with your eyes. Switch halfway.' },
  { name: 'Glute Bridge March', regions: ['glutes', 'hamstrings'], seconds: 45, cue: 'Hips up and level. March one knee up at a time without the hips dropping.' },
  { name: 'Scap Push-Up', regions: ['shoulders', 'chest', 'upperback'], seconds: 45, cue: 'Plank, arms straight. Let the chest sink between the shoulders, then push the floor away.' },
  { name: 'Inchworm to Plank', regions: ['hamstrings', 'shoulders', 'chest'], seconds: 60, cue: 'Walk the hands out to plank, pause, walk back.' },
  { name: 'Push-Up to Down Dog', regions: ['chest', 'shoulders', 'calves', 'hamstrings'], seconds: 45, cue: 'One push-up, then push the hips up into down dog and pedal the heels.' },
  { name: "World's Greatest Stretch", regions: ['hips', 'hamstrings', 'spine'], seconds: 60, cue: 'Lunge, elbow to instep, rotate and reach up. Alternate sides slowly.' },
  { name: 'Walking Lunge with Reach', regions: ['hips', 'quads', 'glutes'], seconds: 60, cue: 'Long step, sink the back knee, reach both arms up. Alternate legs.' },
  { name: 'Squat to Stand', regions: ['quads', 'adductors', 'hamstrings'], seconds: 45, cue: 'Grab the toes, sink into a deep squat with the chest up, then stand. Slow.' },
  { name: 'Lateral Lunge Shift', regions: ['adductors', 'glutes'], seconds: 45, cue: 'Wide stance. Shift side to side, sitting into each hip.' },
  { name: 'Hip Circle + Leg Swing', regions: ['hips', 'adductors', 'hamstrings'], seconds: 60, cue: '10 hip circles each direction, then 10 leg swings each side.' },
  { name: 'Bodyweight Good Morning', regions: ['hamstrings', 'lowback'], seconds: 45, cue: 'Hands behind the head, soft knees. Hinge until the hamstrings pull, then stand.' },
  { name: 'Ankle Rocks + Calf Raises', regions: ['calves'], seconds: 45, cue: 'Rock the knee over the toes, then 10 slow calf raises. Both sides.' },
  { name: 'Arm Circles', regions: ['shoulders', 'chest'], seconds: 45, cue: 'Small to big circles, forward then back.' },
  { name: 'Wall Slides', regions: ['shoulders', 'upperback'], seconds: 45, cue: 'Back and arms flat on a wall. Slide the arms up and down without losing contact.' },
  { name: 'Band Dislocates', regions: ['shoulders', 'chest', 'upperback'], seconds: 45, needs: ['bands'], cue: 'Wide grip, arms straight. Take the band over the head and behind, then back. Slow.' },
  { name: 'Scap Pull-Up', regions: ['lats', 'upperback'], seconds: 45, needs: ['pullup'], cue: 'Hang with straight arms. Pull the shoulders down and back, hold, release.' },
  // v20: a wider pool so back-to-back warm-ups don't repeat.
  { name: 'Quadruped T-Spine Rotation', regions: ['upperback', 'spine', 'shoulders'], seconds: 45, cue: 'On all fours, hand behind the head. Elbow to the opposite wrist, then rotate open. Switch halfway.' },
  { name: 'Bear Crawl Shoulder Tap', regions: ['shoulders', 'chest', 'quads'], seconds: 45, cue: 'Knees an inch off the floor. Tap opposite shoulder, keep the hips still.' },
  { name: 'Leg Cradle Walk', regions: ['glutes', 'hips'], seconds: 45, cue: 'Step, pull the shin up toward the chest, stand tall. Alternate legs.' },
  { name: 'Prisoner Squat', regions: ['quads', 'glutes', 'upperback'], seconds: 45, cue: 'Hands behind the head, elbows wide. Slow squat, chest up.' },
  { name: 'Lateral Band Walk', regions: ['glutes', 'hips'], seconds: 45, needs: ['bands'], cue: 'Band above the knees, half squat. Step sideways, toes forward. Switch direction halfway.' },
  { name: 'Jumping Jacks', impact: true, regions: ['calves', 'shoulders'], seconds: 45, cue: 'Light on the toes. Step them out if you want it quieter.' },
  { name: 'Torso Twist + Reach', regions: ['spine', 'shoulders', 'lats'], seconds: 45, cue: 'Feet wide. Rotate side to side, reach up and over. Easy rhythm.' },
];

// Static holds, in the order they run (standing → kneeling → lying down).
const COOLDOWN_STRETCHES: MobilityEx[] = [
  { name: 'Wall Calf Stretch', regions: ['calves'], seconds: 30, sides: true, cue: 'Hands on a wall, back leg straight, heel down. Lean in.' },
  { name: 'Standing Quad Stretch', regions: ['quads', 'hips'], seconds: 30, sides: true, cue: 'Heel to glute, knees together. Hold something for balance.' },
  { name: 'Standing Forward Fold', regions: ['hamstrings', 'lowback'], seconds: 60, cue: 'Soft knees, let the head hang. Breathe out and sink a little lower.' },
  { name: 'Doorway Chest Stretch', regions: ['chest', 'shoulders'], seconds: 30, sides: true, cue: 'Forearm on a door frame, step through. Open the chest.' },
  { name: 'Cross-Body Shoulder Stretch', regions: ['shoulders', 'upperback'], seconds: 30, sides: true, cue: 'Arm across the chest, ease it in at the elbow. Shoulder stays down.' },
  { name: 'Overhead Triceps Stretch', regions: ['arms', 'lats'], seconds: 30, sides: true, cue: 'Hand down the upper back. The other hand eases the elbow back.' },
  { name: 'Wrist and Forearm Stretch', regions: ['arms'], seconds: 45, cue: 'Arm straight, palm up, ease the fingers back. Then palm down. Both arms.' },
  { name: 'Upper Trap Stretch', regions: ['upperback'], seconds: 30, sides: true, cue: 'Ear toward the shoulder, opposite hand reaches for the floor. Gentle.' },
  { name: 'Dead Hang', regions: ['lats', 'shoulders', 'spine'], seconds: 30, needs: ['pullup'], cue: 'Hang loose from the bar. Let the shoulders open. Breathe.' },
  { name: 'Kneeling Hip Flexor Stretch', regions: ['hips', 'quads'], seconds: 40, sides: true, cue: 'Half-kneeling. Squeeze the back glute and shift forward gently.' },
  { name: 'Couch Stretch', regions: ['quads', 'hips'], seconds: 40, sides: true, cue: 'Back knee by a wall or couch, shin up it. Tall chest, squeeze the glute.' },
  { name: 'Kneeling Lat Stretch', regions: ['lats', 'shoulders'], seconds: 45, cue: 'Hands on a bench or chair, sit the hips back. Let the chest sink.' },
  { name: 'Thread-the-Needle', regions: ['upperback', 'spine', 'shoulders'], seconds: 30, sides: true, cue: 'On all fours, slide one arm under. Rest the shoulder and ear down.' },
  { name: 'Downward Dog', regions: ['calves', 'hamstrings', 'shoulders'], seconds: 45, cue: 'Hips high, heels toward the floor. Push the floor away.' },
  { name: "Child's Pose", regions: ['lats', 'lowback', 'spine'], seconds: 60, cue: 'Knees wide, arms long. Breathe into your back.' },
  { name: 'Frog Stretch', regions: ['adductors', 'hips'], seconds: 45, cue: 'Knees wide on the floor, shins parallel. Rock the hips back gently.' },
  { name: 'Pigeon Pose', regions: ['glutes', 'hips'], seconds: 45, sides: true, cue: 'Front shin across, back leg long. Fold forward and breathe.' },
  { name: 'Cobra Stretch', regions: ['spine'], seconds: 45, cue: 'Hips down, press the chest up. Gentle on the low back.' },
  { name: 'Butterfly Stretch', regions: ['adductors', 'hips'], seconds: 60, cue: 'Soles together, knees wide. Tall spine, lean forward slowly.' },
  { name: 'Supine Hamstring Stretch', regions: ['hamstrings', 'calves'], seconds: 40, sides: true, cue: 'On your back, one leg up. Hands behind the thigh, knee soft.' },
  { name: 'Figure-Four Stretch', regions: ['glutes', 'hips'], seconds: 40, sides: true, cue: 'On your back, ankle over the opposite knee. Pull the thigh in.' },
  { name: 'Supine Spinal Twist', regions: ['spine', 'lowback', 'glutes'], seconds: 40, sides: true, cue: 'Knees to one side, arms wide. Both shoulders stay down.' },
  { name: 'Happy Baby', regions: ['hips', 'adductors', 'lowback'], seconds: 45, cue: 'On your back, hold the feet, knees toward the armpits. Rock gently.' },
];

const POSITION_WEIGHT = [1, 0.8, 0.6, 0.5, 0.4];

function regionWeights(moves: CatalogEx[], mode: CardioMode | null): Map<Region, number> {
  const w = new Map<Region, number>();
  const add = (regions: Region[], scale: number) => regions.forEach((r, i) =>
    w.set(r, (w.get(r) ?? 0) + scale * (POSITION_WEIGHT[i] ?? 0.4)));
  for (const ex of moves) add(PATTERN_REGIONS[ex.pattern], 1);
  if (mode) add(CARDIO_REGIONS[mode.label] ?? [], moves.length ? 1 : 3);
  if (!w.size) add(['hips', 'hamstrings', 'spine', 'shoulders'], 1);
  return w;
}

const mobilityCost = (m: MobilityEx) => m.seconds * (m.sides ? 2 : 1);

// Greedy cover: each pick favours regions the day worked hardest, then those
// regions count for less so the next pick covers something else.
// `recent` holds the picks of the last few workouts (newest last): a drill used
// in the previous workout scores about half, one used three workouts ago
// barely less than fresh, so neighbouring days don't open the same way.
const RECENT_WORKOUTS = 5;
const recentPenalty = (name: string, recent: string[][]) =>
  recent.reduce((f, names, i) => names.includes(name) ? f * (0.35 + 0.65 * (recent.length - 1 - i) / RECENT_WORKOUTS) : f, 1);

function pickMobility(
  list: MobilityEx[], weights: Map<Region, number>, budgetSec: number, maxItems: number,
  g: Gear, rand: () => number, exclude: Set<string> = new Set(), recent: string[][] = [],
): MobilityEx[] {
  const w = new Map(weights);
  const pool = list.filter(m => !exclude.has(m.name) && (m.needs ?? []).every(n => g[n]));
  const jitter = new Map(pool.map(m => [m.name, (0.75 + rand() * 0.5) * recentPenalty(m.name, recent)]));
  const chosen: MobilityEx[] = [];
  let left = budgetSec;
  while (chosen.length < maxItems) {
    let best: MobilityEx | null = null;
    let bestScore = 0;
    for (const m of pool) {
      if (chosen.includes(m) || mobilityCost(m) > left) continue;
      const score = m.regions.reduce((t, r, i) => t + (w.get(r) ?? 0) * (i === 0 ? 1 : 0.7), 0) * jitter.get(m.name)!;
      if (score > bestScore) { best = m; bestScore = score; }
    }
    if (!best) break;
    chosen.push(best);
    left -= mobilityCost(best);
    for (const r of best.regions) w.set(r, (w.get(r) ?? 0) * 0.35);
  }
  // Run in catalog order (floor to standing, standing to lying), not pick order.
  return chosen.sort((a, b) => list.indexOf(a) - list.indexOf(b));
}

function mobilityExercises(m: MobilityEx): any[] {
  const make = (name: string) => ({ name, type: 'time', duration: m.seconds, sets: 1, weight: 0, cue: m.cue });
  return m.sides ? [make(`${m.name} (Right)`), make(`${m.name} (Left)`)] : [make(m.name)];
}

function warmupSection(minutes: number, g: Gear, mode: CardioMode, weights: Map<Region, number>, rand: () => number, recent: string[][] = [], lowImpact = false) {
  const count = minutes <= 3 ? 1 : minutes <= 5 ? 2 : 3;
  const list = lowImpact ? WARMUP_DRILLS.filter(d => !d.impact) : WARMUP_DRILLS;
  const drills = pickMobility(list, weights, minutes * 60 - 60, count, g, rand, new Set(), recent);
  const easySec = Math.max(60, minutes * 60 - drills.reduce((t, d) => t + mobilityCost(d), 0));
  return {
    name: 'Warm-Up', duration: minutes,
    exercises: [
      { name: mode.easy, type: 'time', duration: easySec, sets: 1, weight: 0, cue: 'Easy pace. Get warm and breathing.' },
      ...drills.flatMap(mobilityExercises),
    ],
  };
}

function cooldownSection(minutes: number, g: Gear, weights: Map<Region, number>, rand: () => number, warmup: any, recent: string[][] = []) {
  // A drill the warm-up just used (Cat-Cow) isn't repeated as a stretch.
  const used = new Set<string>(warmup.exercises.map((e: any) => String(e.name)));
  const stretches = pickMobility(COOLDOWN_STRETCHES, weights, minutes * 60, 8, g, rand, used, recent);
  return { name: 'Cool-Down', duration: minutes, exercises: stretches.flatMap(mobilityExercises) };
}

// ── Main blocks ───────────────────────────────────────────────────────────────
// The first ANCHORS slots are the day's main lifts: the same move every week
// of the plan, so the load and reps can progress against something fixed.
// The rest are accessories that change week to week. (Fixed main lifts with
// planned variation around them beat random rotation for strength; variety
// mainly helps motivation.)
const ANCHORS = 2;
const STRENGTH_PATTERNS: Partial<Record<Focus, Slot[]>> = {
  'strength-lower': ['squat', 'hinge', 'lunge', 'carry', 'core', 'power'],
  'strength-upper': ['push-h', 'pull', 'push-v', 'pull', 'core', 'carry'],
  'strength-full': ['squat', 'push-h', 'hinge', 'pull', 'lunge', 'core'],
  'strength-a': ['squat', 'push-h', 'pull', 'lunge', 'core', 'carry'],
  'strength-b': ['hinge', 'pull', 'push-v', 'lunge', 'carry', 'core'],
};

function exSeconds(ex: CatalogEx, sets: number, rest: number): number {
  const work = ex.kind === 'time' ? ex.seconds ?? 30 : SET_WORK_SEC;
  return sets * ((ex.sides ? 2 : 1) * work + rest);
}

// Anchors are the same for every `variant`; accessories take the
// `variant`-th option, skipping `avoid` (another strength day's anchors, so
// Monday's accessory isn't Thursday's main lift).
function chooseStrength(ctx: Ctx, focus: Focus, mainMin: number, variant: number, bodyweight: boolean, avoid: Set<string> = new Set()): CatalogEx[] {
  const patterns = STRENGTH_PATTERNS[focus] ?? STRENGTH_PATTERNS['strength-full']!;
  const used = new Set<string>();
  const chosen: CatalogEx[] = [];
  let budget = mainMin * 60;
  for (let round = 0; round < 3; round++) {
    for (const [i, p] of patterns.entries()) {
      const anchor = round === 0 && i < ANCHORS;
      const ex = anchor
        ? pick(ctx, p, used, 0, { bodyweight, heaviest: !bodyweight })
        : pick(ctx, p, new Set([...used, ...avoid]), variant, { bodyweight });
      if (ex) used.add(ex.name);
      if (!ex) continue;
      // Accessories are budgeted a set lighter than the anchors.
      const cost = exSeconds(ex, BUDGET_DOSE.sets - (anchor ? 0 : 1), BUDGET_DOSE.rest);
      // Short sessions may get a single move rather than run long.
      if (chosen.length >= (mainMin >= 15 ? 2 : 1) && cost > budget + 60) { used.delete(ex.name); continue; }
      chosen.push(ex);
      budget -= cost;
      if (budget < 120) return chosen;
    }
  }
  return chosen;
}

// Sets fill the session: as many as the chosen moves need to reach the main
// block's minutes at load-week rest (2–6), one fewer on deload.
// Anchors (the first ANCHORS moves) get one set more than accessories.
// Peak week's step up the rack is for the big lifts. Core and balance drills
// (halo, Turkish get-up) and one-arm overhead presses would jump to the
// heaviest bell, so they hold the load-week weight and reps instead.
const noStepUp = (ex: CatalogEx) => ex.pattern === 'core' || ex.pattern === 'balance' || (ex.plane === 'v' && !!ex.sides);

function strengthSection(moves: CatalogEx[], phase: Phase, g: Gear, mainMin: number) {
  const d = DOSE[phase];
  const accSets = (n: number) => Math.max(2, n - 1);
  const cost = (n: number) => moves.reduce((t, ex, i) => t + exSeconds(ex, i < ANCHORS ? n : accSets(n), BUDGET_DOSE.rest), 0);
  let fill = 2;
  while (fill < 6 && cost(fill + 1) <= mainMin * 60 * 1.05) fill++;
  const anchorSets = phase === 'deload' ? Math.max(2, fill - 1) : fill;
  const exercises = moves.flatMap((ex, i) => {
    const sets = i < ANCHORS ? anchorSets : accSets(anchorSets);
    const hold = d.weightStep > 0 && noStepUp(ex);
    const weight = weightFor(ex, g, hold ? 0 : d.weightStep);
    const loaded = weight > 0;
    const repsDelta = hold && loaded ? DOSE.load.repsDelta : d.repsDelta;
    const reps = ex.kind === 'sets' ? Math.max(4, (ex.reps ?? 10) + (loaded ? repsDelta : d.bwRepsDelta)) : undefined;
    const seconds = ex.kind === 'time' ? Math.max(20, (ex.seconds ?? 30) + (phase === 'peak' ? 10 : phase === 'deload' ? -10 : 0)) : undefined;
    return toExercises(ex, { sets, reps, seconds, weight, rest: d.rest });
  });
  return { name: 'Main Block', duration: mainMin, exercises };
}

// Bodyweight circuit: the same moves done round-robin.
function circuitSection(moves: CatalogEx[], phase: Phase, mainMin: number) {
  const d = DOSE[phase];
  const perRound = moves.reduce((t, ex) => t + exSeconds(ex, 1, 15), 0) + 60;
  const rounds = Math.max(2, Math.min(10, Math.round((mainMin * 60) / perRound) + (phase === 'deload' ? -1 : 0)));
  const exercises = moves.flatMap(ex => toExercises(ex, {
    sets: rounds,
    reps: ex.kind === 'sets' ? Math.max(5, (ex.reps ?? 10) + d.bwRepsDelta) : undefined,
    seconds: ex.seconds,
    weight: 0,
    rest: 15,
  }));
  return { name: 'Bodyweight Circuit', duration: mainMin, circuitRounds: rounds, restBetweenRounds: 60, exercises };
}

const HIIT_WORK: Record<Phase, [number, number]> = {
  foundation: [30, 30], load: [40, 20], peak: [45, 15], deload: [30, 30],
};

function hiitMoves(ctx: Ctx, variant: number): CatalogEx[] {
  const used = new Set<string>();
  return (['conditioning', 'squat', 'push', 'power', 'core', 'conditioning'] as Pattern[])
    .map(p => pick(ctx, p, used, variant, { noSides: true }))
    .filter((e): e is CatalogEx => !!e);
}

function hiitCircuit(moves: CatalogEx[], phase: Phase, mainMin: number, g: Gear, floors = false) {
  const [work, rest] = HIIT_WORK[phase];
  const n = mainMin < 15 ? 3 : mainMin < 25 ? 4 : moves.length;
  const list = moves.slice(0, n);
  const rounds = Math.max(2, Math.round((mainMin * 60 + 60) / (list.length * (work + rest) + 60)));
  const exercises = list.map(ex => ({
    name: ex.name, type: 'time', duration: work, sets: rounds,
    weight: weightFor(ex, g, -1, floors ? BLOCK_FLOOR : null), rest, cue: ex.cue,
  }));
  return {
    name: `HIIT ${work}/${rest}`, duration: mainMin, circuitRounds: rounds, restBetweenRounds: 60,
    exercises,
  };
}

function blockMovement(ex: CatalogEx, g: Gear, floors: boolean) {
  const weight = weightFor(ex, g, -1, floors ? BLOCK_FLOOR : null);
  return ex.kind === 'time'
    ? { name: ex.name, type: 'time', duration: Math.min(ex.seconds ?? 30, 40), sets: 1, weight, cue: ex.cue }
    : { name: ex.name, type: 'sets', sets: 1, reps: ex.blockReps ?? ex.reps ?? 10, weight, cue: ex.cue };
}

// Benchmark blocks (AMRAP / EMOM / For Time) keep the same movements and reps
// every week, so results line up against the first week's score.
function wodMoves(ctx: Ctx, focus: Focus, bodyweight: boolean, variant: number): CatalogEx[] {
  const used = new Set<string>();
  const patterns: Pattern[] = focus === 'wod-emom' || focus === 'hiit-emom'
    ? ['power', 'push', 'squat', 'core']
    : ['conditioning', 'push', 'squat', 'pull', 'core'];
  const opts: PickOpts = { noSides: true, bodyweight };
  return patterns
    .map(p => pick(ctx, p, used, variant, { ...opts, kind: 'sets' }) ?? pick(ctx, p, used, variant, opts))
    .filter((e): e is CatalogEx => !!e)
    .slice(0, focus === 'wod-fortime' ? 3 : 4);
}

function wodSections(focus: Focus, moves: CatalogEx[], mainMin: number, g: Gear, phase: Phase, floors: boolean): any[] {
  const movements = moves.map(ex => blockMovement(ex, g, floors));
  // One block past ~30 minutes is a slog: long sessions split into parts of
  // about 25 minutes, with 2 minutes' rest between them.
  const count = mainMin > 32 ? Math.ceil((mainMin + 2) / 27) : 1;
  const each = Math.floor((mainMin - 2 * (count - 1)) / count);
  const parts = Array.from({ length: count }, (_, i) => i === 0 ? mainMin - 2 * (count - 1) - each * (count - 1) : each);
  const first = parts[0];
  const sections: any[] = [];
  if (focus === 'wod-amrap') {
    sections.push({
      name: `${first}-min AMRAP`, duration: first, amrap: true, restAfter: 120,
      amrapNote: `As many rounds as possible in ${first} minutes. Tap +1 ROUND after each full round.`,
      exercises: movements,
    });
  } else if (focus === 'wod-emom' || focus === 'hiit-emom') {
    const mins = Math.max(movements.length, Math.floor(first / movements.length) * movements.length);
    sections.push({
      name: `EMOM ${mins}`, duration: mins, emom: true, restAfter: 120,
      emomNote: 'Start each movement at the top of the minute. Rest whatever is left.',
      exercises: movements,
    });
  } else {
    const roundSec = movements.reduce((t, m: any) => t + (m.type === 'time' ? m.duration : (m.reps ?? 10) * 3.5), 0) + 20;
    const rounds = Math.max(2, Math.min(10, Math.round((first * 60 * 0.8) / roundSec)));
    sections.push({
      name: `${rounds} Rounds For Time`, forTime: true, rounds, timeCap: first, restAfter: 120,
      forTimeNote: `${rounds} rounds as fast as you can, ${first}-minute cap. Tap +1 ROUND after each.`,
      exercises: movements,
    });
  }
  // Later parts: timed EMOMs on two movements at a time, rotating through the
  // list so each part works something different. Work time follows the phase.
  const [work] = HIIT_WORK[phase];
  parts.slice(1).forEach((mins, i) => {
    const pair = [0, 1].map(k => movements[(2 * (i + 1) + k) % movements.length]);
    sections.push({
      name: `Part ${i + 2} — EMOM ${mins}`, duration: mins, emom: true, restAfter: 120,
      emomNote: `${work} seconds of work at the top of each minute, alternating movements.`,
      exercises: pair.map((m: any) => ({ ...m, type: 'time', duration: work, reps: undefined })),
    });
  });
  // Only the cool-down follows the last block: a minute's rest is plenty.
  sections[sections.length - 1].restAfter = 60;
  return sections;
}

// ── Functional day ────────────────────────────────────────────────────────────
// Power first while fresh (muscle power fades faster with age than strength,
// and fast lifts train it), then a carry / balance circuit, then a short
// finisher whose format alternates week to week.
interface FunctionalMoves { power: CatalogEx[]; circuit: CatalogEx[]; finisher: CatalogEx[] }

function functionalMoves(ctx: Ctx, variant: number): FunctionalMoves {
  const used = new Set<string>();
  const one = (slot: Slot, o: PickOpts = {}) => pick(ctx, slot, used, variant, o);
  const some = (xs: (CatalogEx | null)[]) => xs.filter((e): e is CatalogEx => !!e);
  return {
    power: some([one('power', { kind: 'sets', noSides: true }), one('power', { kind: 'sets', noSides: true })]),
    circuit: some([one('carry'), one('balance')]),
    finisher: some([
      one('conditioning', { noSides: true }),
      one(variant % 2 ? 'push-h' : 'squat', { noSides: true, kind: 'sets' }),
    ]),
  };
}

const POWER_REST = 75;
const POWER_SETS: Record<Phase, number> = { foundation: 3, load: 3, peak: 3, deload: 2 };

function functionalSections(m: FunctionalMoves, phase: Phase, mainMin: number, g: Gear, week: number, floors: boolean): any[] {
  const sections: any[] = [];
  let left = mainMin * 60;
  const sets = POWER_SETS[phase];
  // Fewer power moves on a short day so the circuit still fits.
  const power = mainMin < 18 ? m.power.slice(0, 1) : m.power;
  if (power.length) {
    const exercises = power.flatMap(ex => toExercises(ex, {
      sets,
      // Low reps, done fast: stop the set before the speed drops.
      reps: Math.max(5, Math.round((ex.reps ?? 10) * 0.6)),
      weight: weightFor(ex, g, 0, floors ? POWER_FLOOR : null),
      rest: POWER_REST,
    }));
    const sec = power.reduce((t, ex) => t + exSeconds(ex, sets, POWER_REST), 0);
    left -= sec;
    sections.push({ name: 'Power', duration: Math.round(sec / 60), exercises });
  }
  if (m.circuit.length) {
    const perRound = m.circuit.reduce((t, ex) => t + exSeconds(ex, 1, 15), 0) + 45;
    const finisherMin = mainMin >= 18 ? 6 : 0;
    const rounds = Math.max(2, Math.min(4, Math.floor((left - finisherMin * 60) / perRound)));
    sections.push({
      name: 'Carry & Balance', duration: Math.round((rounds * perRound - 45) / 60),
      circuitRounds: rounds, restBetweenRounds: 45,
      exercises: m.circuit.flatMap(ex => toExercises(ex, {
        sets: rounds,
        reps: ex.kind === 'sets' ? ex.reps : undefined,
        seconds: ex.seconds,
        weight: weightFor(ex, g, 0),
        rest: 15,
      })),
    });
    left -= rounds * perRound - 45;
  }
  const mins = Math.floor(left / 60) - 1;
  if (mins >= 4 && m.finisher.length) {
    const movements = m.finisher.map(ex => blockMovement(ex, g, floors));
    if (week % 2 === 0) {
      const even = Math.max(movements.length, Math.floor(mins / movements.length) * movements.length);
      sections.push({
        name: `Finisher — EMOM ${even}`, duration: even, emom: true, restAfter: 60,
        emomNote: 'Start each movement at the top of the minute. Rest whatever is left.',
        exercises: movements,
      });
    } else {
      sections.push({
        name: `Finisher — ${mins}-min AMRAP`, duration: mins, amrap: true, restAfter: 60,
        amrapNote: `As many rounds as possible in ${mins} minutes. Tap +1 ROUND after each full round.`,
        exercises: movements,
      });
    }
  }
  return sections;
}

// Norwegian 4x4: four-minute efforts at about 85–95% of max heart rate with
// three easy minutes between. Built up over the block, cut back on deload.
const VO2_SHAPE: Record<Phase, [number, number]> = {
  foundation: [180, 120], load: [240, 180], peak: [240, 150], deload: [120, 180],
};

function vo2Sections(mainMin: number, mode: CardioMode, phase: Phase): any[] {
  const [work, rest] = VO2_SHAPE[phase];
  const rounds = Math.max(2, Math.min(4, Math.floor((mainMin * 60 + rest) / (work + rest))));
  const sections: any[] = [{
    name: 'Intervals', duration: Math.round((rounds * (work + rest)) / 60),
    exercises: [{
      name: mode.hard, type: 'time', duration: work, sets: rounds, weight: 0, rest,
      cue: `${rounds} rounds: ${work / 60} minutes hard, about 85 to 95% of max heart rate. ${rest / 60} minutes easy between.`,
    }],
  }];
  // Long sessions finish with easy aerobic work rather than a fifth interval.
  const extra = mainMin - Math.round((rounds * (work + rest)) / 60);
  if (extra >= 5) {
    sections.push({
      name: 'Steady State', duration: extra,
      exercises: [{ name: mode.steady, type: 'time', duration: extra * 60, sets: 1, weight: 0, cue: 'Zone 2 — conversational pace.' }],
    });
  }
  return sections;
}

// Two interval shapes per phase; alternate weeks use the other one.
const INTERVALS: Record<Phase, [number, number]>[] = [
  { foundation: [60, 60], load: [90, 60], peak: [60, 30], deload: [45, 90] },
  { foundation: [30, 30], load: [120, 60], peak: [40, 20], deload: [30, 60] },
];

// Distance work for the modes that measure it (run, row): repeats on interval
// days and the piece in a cardio + weights block. `pace` is a rough hard-effort
// seconds per 100 m, used only to size rounds and time caps.
interface DistanceSpec { repeat: [number, number]; mix: [number, number]; pace: number }
const DISTANCE: Record<string, DistanceSpec> = {
  Run: { repeat: [400, 800], mix: [200, 400], pace: 33 },
  Row: { repeat: [500, 1000], mix: [250, 500], pace: 26 },
};
const distanceSec = (meters: number, d: DistanceSpec) => Math.round((meters / 100) * d.pace);

// "6 × 400 m Repeats" as a For Time block, so the finish time is logged and
// the next time's repeats have a number to beat. Short and long pieces
// alternate every other time.
function repeatSections(mainMin: number, mode: CardioMode, phase: Phase, long: boolean): any[] {
  const d = DISTANCE[mode.label];
  const meters = d.repeat[long ? 1 : 0];
  const work = distanceSec(meters, d);
  const recover = (long ? 120 : 90) + (phase === 'deload' ? 30 : 0);
  const per = work + recover;
  const fit = Math.floor((mainMin * 60) / (per * 1.15));
  const rounds = Math.max(2, Math.min(10, fit - (phase === 'deload' ? 1 : 0)));
  return [{
    name: `${rounds} × ${meters} m Repeats`, forTime: true, rounds, timeCap: mainMin, restAfter: 60,
    forTimeNote: `Each round: ${meters} m hard, then ${recover} seconds easy. Tap +1 ROUND after each. Keep every repeat about the same pace.`,
    exercises: [
      { name: mode.hard, type: 'distance', distance: meters, sets: 1, weight: 0, cue: 'Hard but even: the last one as fast as the first.' },
      { name: mode.easy, type: 'time', duration: recover, sets: 1, weight: 0, cue: 'Easy. Get your breath back.' },
    ],
  }];
}

function cardioSections(focus: Focus, mainMin: number, mode: CardioMode, phase: Phase, week: number, distance = false): any[] {
  if (focus === 'cardio-intervals' && distance && DISTANCE[mode.label]) {
    return repeatSections(mainMin, mode, phase, Math.floor(week / 2) % 2 === 1);
  }
  if (focus === 'cardio-steady') {
    const zone = phase === 'peak' ? 'Upper Zone 2 — you can talk, just.' : phase === 'deload' ? 'Easy — fully conversational.' : 'Zone 2 — conversational pace.';
    return [{
      name: 'Steady State', duration: mainMin,
      exercises: [{ name: mode.steady, type: 'time', duration: mainMin * 60, sets: 1, weight: 0, cue: zone }],
    }];
  }
  const [work, rest] = INTERVALS[week % 2][phase];
  const rounds = Math.max(3, Math.floor((mainMin * 60) / (work + rest)));
  return [{
    name: 'Intervals', duration: mainMin,
    exercises: [{
      name: mode.hard, type: 'time', duration: work, sets: rounds, weight: 0, rest,
      cue: `${rounds} rounds: ${work} seconds hard, ${rest} seconds easy.`,
    }],
  }];
}

// ── Hybrid day ────────────────────────────────────────────────────────────────
// Warm-up → muscle focus → HIIT block → core → cool-down. The muscle block
// trains one area hard (its first ANCHORS lifts fixed for the plan, the rest
// rotating); the HIIT block is full-body and complements it, so the three days
// together cover legs, chest and arms, and back and shoulders every week while
// the HIIT blocks keep the heart rate up for conditioning and calorie burn.
type HybridFocus = 'hybrid-legs' | 'hybrid-push' | 'hybrid-pull';
const HYBRID: Record<HybridFocus, { label: string; muscle: Slot[]; hiit: Pattern[] }> = {
  'hybrid-legs': { label: 'Legs', muscle: ['squat', 'hinge', 'lunge', 'balance'], hiit: ['power', 'conditioning', 'push'] },
  'hybrid-push': { label: 'Chest & Arms', muscle: ['push-h', 'arms', 'arms', 'push-h'], hiit: ['power', 'conditioning', 'hinge'] },
  'hybrid-pull': { label: 'Back & Shoulders', muscle: ['pull', 'push-v', 'arms', 'pull'], hiit: ['power', 'conditioning', 'squat'] },
};
const isHybrid = (f: Focus): f is HybridFocus => f in HYBRID;

// The HIIT block's format rotates by week and day, so no two hybrid days in a
// week and no day two weeks running use the same one. The legs day opens week
// 1 with the benchmark AMRAP and repeats it as the retest in the last week.
// 'mix' alternates a run / row / bike piece with two weighted moves.
type HiitFormat = 'amrap' | 'emom' | 'intervals' | 'mix' | 'fortime';
const HIIT_FORMATS: HiitFormat[] = ['amrap', 'emom', 'intervals', 'mix', 'fortime'];
// Benchmark weeks: the legs day has the AMRAP, the other two pick from these.
const NON_AMRAP: HiitFormat[] = HIIT_FORMATS.filter(f => f !== 'amrap');
const HYBRID_INDEX: Record<HybridFocus, number> = { 'hybrid-legs': 0, 'hybrid-push': 1, 'hybrid-pull': 2 };

interface HybridMoves { muscle: CatalogEx[]; hiit: CatalogEx[]; core: CatalogEx[]; format: HiitFormat; bench: boolean }

// Minutes for each part of the main block. The HIIT block's rest-after minute
// is counted against the muscle block.
// Short sessions (about 20 minutes or less) can't fit four parts: they drop
// the core circuit and run the muscle block as a superset.
const HYBRID_SHORT = 14;
export function hybridSplit(main: number) {
  const short = main < HYBRID_SHORT;
  const core = short ? 0 : Math.max(3, Math.min(6, Math.round(main * 0.2)));
  const hiit = Math.max(4, Math.min(15, Math.round(main * 0.35)));
  return { muscle: Math.max(4, main - core - hiit - 1), hiit, core, short };
}

function hybridMoves(ctx: Ctx, f: HybridFocus, wi: number, n: number, main: number): HybridMoves {
  const spec = HYBRID[f];
  const h = HYBRID_INDEX[f];
  const split = hybridSplit(main);
  const used = new Set<string>();
  const count = split.muscle < 8 ? 2 : split.muscle < 14 ? 3 : 4;
  const muscle: CatalogEx[] = [];
  spec.muscle.slice(0, count).forEach((slot, i) => {
    // Arm moves never take the heaviest implement (no 50 lb curls).
    const ex = i < ANCHORS
      ? pick(ctx, slot, used, 0, { heaviest: slot !== 'arms' })
      : pick(ctx, slot, used, wi);
    if (ex) muscle.push(ex);
  });
  const bench = f === 'hybrid-legs' && (wi === 0 || (n > 1 && wi === n - 1));
  const benchWeek = wi === 0 || (n > 1 && wi === n - 1);
  const format: HiitFormat = bench ? 'amrap'
    : benchWeek ? NON_AMRAP[(wi + h) % NON_AMRAP.length]
    : HIIT_FORMATS[(wi + h + 1) % HIIT_FORMATS.length];
  // Variant 0 is the benchmark set; other days and weeks walk through the rest.
  const v = bench ? 0 : 1 + wi * 3 + h;
  // Conditioning may be timed (rope, bag, sprints): far more choice than the
  // three rep-based moves, so blocks don't all lean on mountain climbers.
  const hiit = spec.hiit
    .map(p => p === 'conditioning'
      ? pick(ctx, p, used, v, { noSides: true })
      // Cardio + weights wants real weights next to the run / row.
      : (format === 'mix' ? pick(ctx, p, used, v, { noSides: true, kind: 'sets', loaded: true }) : null)
        ?? pick(ctx, p, used, v, { noSides: true, kind: 'sets' }) ?? pick(ctx, p, used, v, { noSides: true }))
    .filter((e): e is CatalogEx => !!e);
  const core: CatalogEx[] = [];
  const coreCount = split.short ? 0 : split.core >= 5 ? 3 : 2;
  for (let i = 0; i < coreCount; i++) {
    const ex = pick(ctx, 'core', used, wi * 3 + h + i);
    if (ex) core.push(ex);
  }
  return { muscle, hiit, core, format, bench };
}

// Cardio + weights: rounds for time of a run / row piece (or a timed bike or
// bodyweight burst) followed by the block's two lifts, so the heart rate stays
// up through the lifting.
function mixBlock(m: HybridMoves, minutes: number, g: Gear, floors: boolean, mode: CardioMode): any[] {
  const lifts = m.hiit.filter(e => e.pattern !== 'conditioning').slice(0, 2).map(ex => blockMovement(ex, g, floors));
  const d = DISTANCE[mode.label];
  const liftSec = lifts.reduce((t, l: any) => t + (l.type === 'time' ? l.duration : (l.reps ?? 10) * 3.5), 0);
  const roundsFor = (pieceSec: number) => Math.round((minutes * 60 * 0.85) / (pieceSec + liftSec + 30));
  // The longer piece only when it still leaves three rounds.
  const meters = d ? (roundsFor(distanceSec(d.mix[1], d)) >= 3 ? d.mix[1] : d.mix[0]) : 0;
  const piece = d
    ? { name: mode.hard, type: 'distance', distance: meters, sets: 1, weight: 0, cue: 'Hard, but leave enough to lift well.' }
    : { name: mode.hard, type: 'time', duration: 60, sets: 1, weight: 0, cue: 'Hard for the full minute.' };
  const rounds = Math.max(2, Math.min(6, roundsFor(d ? distanceSec(meters, d) : 60)));
  const what = d ? `${meters} m ${mode.label.toLowerCase()}` : `1 minute ${mode.label.toLowerCase()}`;
  return [{
    name: `HIIT — ${mode.label} + Weights, ${rounds} Rounds For Time`, forTime: true, rounds, timeCap: minutes, restAfter: 60,
    forTimeNote: `${rounds} rounds as fast as you can, ${minutes}-minute cap: ${what}, then the weights. Tap +1 ROUND after each.`,
    exercises: [piece, ...lifts],
  }];
}

function hiitBlock(m: HybridMoves, minutes: number, phase: Phase, g: Gear, floors: boolean, mode: CardioMode): any[] {
  // Too short for a piece plus two lifts: plain rounds for time instead.
  if (m.format === 'mix' && minutes >= 8) return mixBlock(m, minutes, g, floors, mode);
  // Interval circuits need at least two rounds of three moves (~7 minutes).
  if (m.format === 'intervals' && minutes < 7) {
    return wodSections('wod-emom', m.hiit, minutes, g, phase, floors).map(s => ({ ...s, name: `HIIT — ${s.name}` }));
  }
  if (m.format === 'intervals') {
    const s = hiitCircuit(m.hiit, phase, minutes, g, floors);
    return [{ ...s, name: `HIIT — ${s.name.replace('HIIT ', '')} Intervals`, restAfter: 60 }];
  }
  const focus: Focus = m.format === 'amrap' ? 'wod-amrap' : m.format === 'emom' ? 'wod-emom' : 'wod-fortime';
  return wodSections(focus, m.hiit, minutes, g, phase, floors).map(s => ({ ...s, name: `HIIT — ${s.name}` }));
}

function coreSection(moves: CatalogEx[], phase: Phase, minutes: number, g: Gear) {
  const d = DOSE[phase];
  const perRound = moves.reduce((t, ex) => t + exSeconds(ex, 1, 15), 0) + 30;
  const rounds = Math.max(2, Math.min(4, Math.round((minutes * 60 + 30) / perRound) - (phase === 'deload' ? 1 : 0)));
  const exercises = moves.flatMap(ex => {
    const weight = weightFor(ex, g, 0);
    return toExercises(ex, {
      sets: rounds,
      reps: ex.kind === 'sets' ? Math.max(6, (ex.reps ?? 10) + (weight > 0 ? 0 : Math.round(d.bwRepsDelta / 2))) : undefined,
      seconds: ex.kind === 'time' ? Math.max(20, (ex.seconds ?? 30) + (phase === 'peak' ? 10 : phase === 'deload' ? -10 : 0)) : undefined,
      weight,
      rest: 15,
    });
  });
  return { name: 'Core', duration: minutes, circuitRounds: rounds, restBetweenRounds: 30, exercises };
}

// Two moves back to back with short rests, for short hybrid sessions.
function supersetSection(moves: CatalogEx[], phase: Phase, g: Gear, minutes: number, name: string) {
  const d = DOSE[phase];
  const list = moves.slice(0, 2);
  const perRound = list.reduce((t, ex) => t + exSeconds(ex, 1, 20), 0) + 45;
  const rounds = Math.max(2, Math.min(4, Math.floor((minutes * 60 + 45) / perRound) - (phase === 'deload' ? 1 : 0)));
  const exercises = list.flatMap(ex => {
    const hold = d.weightStep > 0 && noStepUp(ex);
    const weight = weightFor(ex, g, hold ? 0 : d.weightStep);
    return toExercises(ex, {
      sets: rounds,
      reps: ex.kind === 'sets' ? Math.max(4, (ex.reps ?? 10) + (weight > 0 ? (hold ? DOSE.load.repsDelta : d.repsDelta) : d.bwRepsDelta)) : undefined,
      seconds: ex.kind === 'time' ? ex.seconds : undefined,
      weight,
      rest: phase === 'deload' ? 15 : 20,
    });
  });
  return { name, duration: minutes, circuitRounds: rounds, restBetweenRounds: 45, exercises };
}

function hybridSections(f: HybridFocus, m: HybridMoves, phase: Phase, main: number, g: Gear, floors: boolean, mode: CardioMode): any[] {
  const split = hybridSplit(main);
  const name = `Muscle Focus — ${HYBRID[f].label}`;
  const muscle = split.short
    ? supersetSection(m.muscle, phase, g, split.muscle, name)
    : { ...strengthSection(m.muscle, phase, g, split.muscle), name };
  return [
    muscle,
    ...hiitBlock(m, split.hiit, phase, g, floors, mode),
    ...(m.core.length ? [coreSection(m.core, phase, split.core, g)] : []),
  ];
}

// ── Workout assembly ──────────────────────────────────────────────────────────
interface SlotMoves { strength?: CatalogEx[]; hiit?: CatalogEx[]; wod?: CatalogEx[]; functional?: FunctionalMoves; hybrid?: HybridMoves }

function titleFor(focus: Focus, sections: any[], mode: CardioMode): string {
  switch (focus) {
    case 'strength-lower': return 'Lower Body Strength';
    case 'strength-upper': return 'Upper Body Strength';
    case 'strength-full': return 'Full-Body Strength';
    case 'strength-a': return 'Full-Body Strength A';
    case 'strength-b': return 'Full-Body Strength B';
    case 'functional': return 'Functional Power';
    case 'cardio-vo2': return `4×4 Intervals — ${mode.label}`;
    case 'hybrid-legs': return 'Hybrid — Legs, HIIT & Core';
    case 'hybrid-push': return 'Hybrid — Chest & Arms, HIIT & Core';
    case 'hybrid-pull': return 'Hybrid — Back & Shoulders, HIIT & Core';
    case 'bw-circuit': return 'Bodyweight Strength Circuit';
    case 'hiit-circuit': return 'HIIT Circuit';
    case 'hiit-emom': return 'HIIT EMOM';
    case 'cardio-steady': return `Steady Cardio — ${mode.label}`;
    case 'cardio-intervals': {
      const reps = sections.find(s => s.forTime && /Repeats$/.test(s.name));
      return reps ? `${mode.label} Repeats — ${reps.name.replace(/ Repeats$/, '')}` : `Cardio Intervals — ${mode.label}`;
    }
    default: return sections.find(s => s.amrap || s.emom || s.forTime)?.name ?? 'Conditioning';
  }
}

// "25lb DB" for one weight, "10–45lb DB" for a range; then other gear.
function equipmentOf(sections: any[], movesUsed: CatalogEx[], g: Gear): string[] {
  const out = new Set<string>();
  const weights: Partial<Record<Load, Set<number>>> = {};
  const byName = new Map(movesUsed.map(m => [m.name, m]));
  for (const s of sections) {
    for (const e of s.exercises) {
      const base = String(e.name).replace(/ \((Right|Left)\)$/, '');
      const ex = byName.get(base);
      if (!ex) continue;
      const l = loadAvailable(ex, g);
      if (l === 'vest') out.add('Weighted Vest');
      else if (l && e.weight > 0) (weights[l] ??= new Set()).add(e.weight);
      for (const n of ex.needs ?? []) out.add(NEED_LABEL[n]);
    }
  }
  const loads: string[] = [];
  for (const l of ['kb', 'db', 'sandbag'] as const) {
    const ws = [...(weights[l] ?? [])].sort((a, b) => a - b);
    if (!ws.length) continue;
    const range = ws.length === 1 ? `${ws[0]}` : `${ws[0]}–${ws[ws.length - 1]}`;
    loads.push(`${range}lb ${IMPLEMENT_LABEL[l]}`);
  }
  for (const mode of CARDIO_MODES) {
    if (mode.needs && g[mode.needs] && !(mode.needs === 'run' && g.treadmill) && sections.some(s => s.exercises.some((e: any) => e.name === mode.steady || e.name === mode.hard || e.name === mode.easy))) {
      out.add(NEED_LABEL[mode.needs]);
    }
  }
  const all = [...loads, ...out];
  return all.length ? all : ['Bodyweight'];
}

// `slot` holds this week's moves for the day; `week` and `day` rotate cardio
// machines and seed the warm-up / cool-down choices.
// `cardio` is this day's place among the week's cardio days (0, 1, ...).
interface BuildOpts { phase: Phase; week: number; day: number; cardio?: number }

function buildWorkout(
  ctx: Ctx, focus: Focus, minutes: number, slot: SlotMoves, o: BuildOpts,
): { sections: any[]; moves: CatalogEx[]; mode: CardioMode } {
  const { phase } = o;
  const split = splitSession(minutes);
  const g = ctx.gear;
  const modes = cardioModes(g);
  const isCardio = focus === 'cardio-steady' || focus === 'cardio-intervals' || focus === 'cardio-vo2';
  // Cardio days rotate by day as well as week: a week's two cardio days use
  // different machines, and each day moves on to the next one every week.
  // Other days' mode only seeds the warm-up and the cardio + weights piece.
  const mode = isCardio && o.cardio != null
    ? modes[(o.week + o.cardio) % modes.length]
    : modes[(o.week + o.day) % modes.length];
  let main: any[];
  let moves: CatalogEx[] = [];
  if (focus.startsWith('strength')) {
    moves = slot.strength!;
    main = [strengthSection(moves, phase, g, split.main)];
  } else if (focus === 'bw-circuit') {
    moves = slot.strength!;
    main = [circuitSection(moves, phase, split.main)];
  } else if (focus === 'hiit-circuit') {
    moves = slot.hiit!;
    main = [hiitCircuit(moves, phase, split.main, g)];
  } else if (isHybrid(focus)) {
    const h = slot.hybrid!;
    moves = [...h.muscle, ...h.hiit, ...h.core];
    main = hybridSections(focus, h, phase, split.main, g, ctx.floors, mode);
  } else if (focus === 'functional') {
    const f = slot.functional!;
    moves = [...f.power, ...f.circuit, ...f.finisher];
    main = functionalSections(f, phase, split.main, g, o.week, ctx.floors);
  } else if (focus === 'cardio-vo2' && split.main >= 20) {
    main = vo2Sections(split.main, mode, phase);
  } else if (isCardio) {
    // Interval days alternate time-based and distance repeats (run / row).
    const distance = ((o.week + (o.cardio ?? o.day)) % 2) === 1;
    main = cardioSections(focus === 'cardio-vo2' ? 'cardio-intervals' : focus, split.main, mode, phase, o.week, distance);
  } else {
    moves = slot.wod!;
    main = wodSections(focus, moves, split.main, g, phase, ctx.floors);
  }
  const weights = regionWeights(moves, isCardio ? mode : null);
  const rand = rng(hashSeed(`${ctx.seed}:${o.week}:${o.day}`));
  const warmup = warmupSection(split.warmup, g, mode, weights, rand, ctx.recent, ctx.lowImpact);
  const cooldown = cooldownSection(split.cooldown, g, weights, rand, warmup, ctx.recent);
  // Workouts are built in calendar order, so this is "the last few days".
  const names = [...warmup.exercises, ...cooldown.exercises].map((e: any) => String(e.name).replace(/ \((Right|Left)\)$/, ''));
  ctx.recent = [...ctx.recent, names].slice(-RECENT_WORKOUTS);
  return { sections: [warmup, ...main, cooldown], moves, mode };
}

// The moves for one day: `nth` is which occurrence of this focus it is in the
// week (a block type that comes up twice gets different movements the second
// time), `wi` the 0-based week of an `n`-week plan.
function slotFor(ctx: Ctx, f: Focus, nth: number, wi: number, n: number, minutes: number, anchorsOf: (f: Focus) => Set<string>): SlotMoves {
  const { main } = splitSession(minutes);
  const last = wi === n - 1;
  if (f === 'strength-a' || f === 'strength-b') {
    // A and B take turns through the accessory options; each avoids the
    // other's main lifts.
    const other: Focus = f === 'strength-a' ? 'strength-b' : 'strength-a';
    return { strength: chooseStrength(ctx, f, main, 2 * wi + (f === 'strength-b' ? 1 : 0), false, anchorsOf(other)) };
  }
  if (f.startsWith('strength')) return { strength: chooseStrength(ctx, f, main, wi + nth, false) };
  if (f === 'bw-circuit') return { strength: chooseStrength(ctx, 'strength-full', Math.max(main, 20), wi + nth, true).slice(0, 6) };
  if (f === 'hiit-circuit') return { hiit: hiitMoves(ctx, (last ? 0 : wi % 2) + nth) };
  if (f === 'functional') return { functional: functionalMoves(ctx, wi) };
  if (isHybrid(f)) return { hybrid: hybridMoves(ctx, f, wi, n, main) };
  // Benchmark-style blocks: the benchmark movements (variant 0) in week 1 and
  // the retest week; two other sets alternate in the weeks between. The
  // second day of a type in a week is offset so it never matches the first.
  if (f.startsWith('wod') || f === 'hiit-emom') {
    const v = wi === 0 || last ? 0 : 1 + ((wi + 1) % 2);
    return { wod: wodMoves(ctx, f, false, nth + 2 * v) };
  }
  return {};
}

function slotPicker(ctx: Ctx, minutes: number, n: number) {
  const cache = new Map<string, SlotMoves>();
  // Anchors are the same every week, so variant 0's first moves are the anchors.
  const anchorsOf = (f: Focus) => new Set(
    chooseStrength(ctx, f, splitSession(minutes).main, 0, false).slice(0, ANCHORS).map(e => e.name));
  return (f: Focus, nth: number, wi: number): SlotMoves => {
    const key = `${f}#${nth}#${wi}`;
    if (!cache.has(key)) cache.set(key, slotFor(ctx, f, nth, wi, n, minutes, anchorsOf));
    return cache.get(key)!;
  };
}

function makeCtx(inputs: PlanInputs, seed: number, gear: Gear, travel = false): Ctx {
  const lowImpact = (inputs.age ?? 0) >= 60;
  const base = { seed, gear, lowImpact, floors: !travel && !lowImpact, rand: rng(seed) };
  return { ...base, order: buildOrder(base), recent: [] };
}

// "Bodyweight" as the only style means bodyweight training, whatever the
// equipment list says.
function effectiveGear(inputs: PlanInputs): Gear {
  const onlyBw = inputs.workoutTypes.length > 0 && inputs.workoutTypes.every(t => t === 'bodyweight');
  return onlyBw ? noGear() : inputs.gear;
}

export function generatePlan(inputs: PlanInputs, seed: number, now = new Date()): Plan {
  const id = `p${seed.toString(36)}`;
  const gear = effectiveGear(inputs);
  const ctx = makeCtx(inputs, seed, gear);
  const minutes = inputs.sessionMinutes || DEFAULT_SESSION_MINUTES;
  const phases = phasesFor(inputs.programLengthWeeks);
  const n = phases.length;
  const slotOf = slotPicker(ctx, minutes, n);
  // Week 1's first benchmark-style day is retested in the last week.
  const benchFocus = focusesForWeek(inputs.workoutTypes, 0, n).find(f => f.startsWith('wod') || f === 'hybrid-legs');

  const weeks: PlanWeek[] = phases.map((phase, wi) => {
    const week = wi + 1;
    const focuses = focusesForWeek(inputs.workoutTypes, wi, n);
    const nths = focuses.map((f, di) => focuses.slice(0, di).filter(x => x === f).length);
    const cardioOf = focuses.map((_, di) => focuses.slice(0, di).filter(x => x.startsWith('cardio')).length);
    return {
      week,
      label: `Week ${week} — ${PHASE_LABEL[phase]}`,
      phase,
      progressionNote: PHASE_NOTE[phase],
      workouts: focuses.map((focus, di) => {
        const { sections, moves, mode } = buildWorkout(ctx, focus, minutes, slotOf(focus, nths[di], wi), { phase, week: wi, day: di, cardio: cardioOf[di] });
        const bench = focus === benchFocus && nths[di] === 0 && (week === 1 || week === n);
        return {
          id: `${id}-w${week}d${di + 1}`,
          day: DAYS[di],
          title: titleFor(focus, sections, mode),
          type: FOCUS_TYPE[focus],
          focus,
          duration: splitSession(minutes).total,
          equipment: equipmentOf(sections, moves, gear),
          sections,
          ...(bench ? { benchmarkWorkout: true, benchmarkNote: week === 1 ? 'Benchmark — note your score.' : 'Retest — beat week 1.' } : {}),
        };
      }),
    };
  });

  return { id, version: GENERATOR_VERSION, createdAt: now.toISOString(), inputsKey: planInputsKey(inputs), weeks };
}

// ── Travel ────────────────────────────────────────────────────────────────────
const FOCUS_SUMMARY: Record<Focus, string> = {
  'strength-lower': 'Legs and hips with what you have on hand.',
  'strength-upper': 'Push and pull strength — chest, back, shoulders.',
  'strength-full': 'Whole-body strength, one move per pattern.',
  'bw-circuit': 'Bodyweight strength moves done as a circuit. Just floor space.',
  'hiit-circuit': 'Work / rest intervals. Short, sweaty, done.',
  'hiit-emom': 'Every minute on the minute — rest is whatever you earn.',
  'wod-amrap': 'As many rounds as possible. Beat your last score.',
  'wod-emom': 'Every minute on the minute. Steady and honest.',
  'wod-fortime': 'Set rounds, as fast as you can.',
  'cardio-steady': 'Easy aerobic work to keep the engine running.',
  'cardio-intervals': 'Hard / easy intervals on whatever the hotel has.',
  'strength-a': 'Squat, push and pull, plus rotating accessories.',
  'strength-b': 'Hinge, pull and press, plus rotating accessories.',
  'functional': 'Fast power lifts, carries and balance, then a short finisher.',
  'cardio-vo2': 'Four-minute hard efforts with easy recoveries.',
  'hybrid-legs': 'Legs, then a full-body HIIT block and a core circuit.',
  'hybrid-push': 'Chest and arms, then a full-body HIIT block and a core circuit.',
  'hybrid-pull': 'Back and shoulders, then a full-body HIIT block and a core circuit.',
};

// Travel workouts: one per focus in the user's weekly rotation, built for the
// travel setup's gear and the user's session length.
export function generateTravelWorkouts(inputs: PlanInputs, seed: number): any[] {
  const gear = effectiveGear(inputs);
  const ctx = makeCtx(inputs, seed, gear, true);
  const minutes = inputs.sessionMinutes || DEFAULT_SESSION_MINUTES;
  const focuses = [...new Set(weekFocuses(inputs.workoutTypes))];
  // A rotation with one focus (e.g. cardio only on a cardio-less room) still
  // gives a few choices.
  for (const extra of ['bw-circuit', 'wod-amrap', 'hiit-circuit'] as Focus[]) {
    if (focuses.length >= 3) break;
    if (!focuses.includes(extra)) focuses.push(extra);
  }
  const slotOf = slotPicker(ctx, minutes, 1);
  return focuses.map((focus, i) => {
    const { sections, moves, mode } = buildWorkout(ctx, focus, minutes, slotOf(focus, 0, 0), { phase: 'load', week: 0, day: i });
    return {
      id: `t${seed.toString(36)}-${i + 1}`,
      day: 'Travel',
      travel: true,
      title: titleFor(focus, sections, mode),
      type: FOCUS_TYPE[focus],
      focus,
      duration: splitSession(minutes).total,
      equipment: equipmentOf(sections, moves, gear),
      summary: FOCUS_SUMMARY[focus],
      setup: null,
      requires: [],
      sections,
    };
  });
}

// ── Estimates (tests and UI sanity) ───────────────────────────────────────────
// Rough wall-clock minutes for a generated workout, using the same per-set
// assumptions the generator budgets with.
export function estimateMinutes(workout: any): number {
  let sec = 0;
  for (const s of workout.sections) {
    if (s.amrap || s.emom) { sec += s.duration * 60 + (s.restAfter ?? 0); continue; }
    if (s.forTime) { sec += s.timeCap * 60 * 0.85 + (s.restAfter ?? 0); continue; }
    const rounds = s.circuitRounds ?? 1;
    for (const e of s.exercises) {
      const work = e.type === 'time' ? e.duration : SET_WORK_SEC;
      const sets = s.circuitRounds ? rounds : e.sets || 1;
      sec += sets * (work + (e.rest ?? 0));
    }
    if (s.circuitRounds) sec += (rounds - 1) * (s.restBetweenRounds ?? 0);
  }
  return sec / 60;
}

export function catalogNames(): string[] {
  return CATALOG.map(e => e.name);
}

// Every exercise name a generated plan can announce (sides merged), so the
// voice assets can cover them: catalog moves, warm-up drills, stretches and
// cardio pieces.
export function spokenMoveNames(): string[] {
  return [...new Set([
    ...CATALOG.map(e => e.name),
    ...WARMUP_DRILLS.map(m => m.name),
    ...COOLDOWN_STRETCHES.map(m => m.name),
    ...CARDIO_MODES.flatMap(m => [m.steady, m.hard, m.easy]),
  ])];
}

export function isBodyweightMove(name: string): boolean {
  const ex = CATALOG.find(e => e.name === name.replace(/ \((Right|Left)\)$/, ''));
  return !!ex && !ex.load && !ex.needs?.length;
}
