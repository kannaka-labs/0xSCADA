#!/usr/bin/env node
/**
 * Plant feed simulator.
 *
 * Feeds about a hundred plausible soybean extraction and refining tags to a
 * 0xSCADA instance through its public API, and raises and clears a few alarms,
 * so the plant operations screen can be demonstrated and load-tested without
 * the real plant simulation.
 *
 *   SCADA_API_KEY=... node scripts/plant-feed-sim.mjs --url http://127.0.0.1:5000/scada
 *
 * Options:
 *   --url <base>        Base URL including any path prefix (env SCADA_URL,
 *                       default http://127.0.0.1:5000)
 *   --interval <ms>     Time between scans (default 1000)
 *   --duration <s>      Stop after this many seconds (default 0 = run until killed)
 *   --source <name>     Source name sent with each scan (default plant-feed-sim)
 *   --no-alarms         Do not raise or clear alarms
 *   --quiet             Print only the final summary
 *
 * The API key is read from the SCADA_API_KEY environment variable only, so it
 * never appears in a process listing. It needs the scopes `tags.ingest`,
 * `alarms.ingest` and `alarms.clear`.
 *
 * Needs Node 18 or newer (global fetch). No dependencies.
 */

// ── Arguments ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const options = {
    url: process.env.SCADA_URL || "http://127.0.0.1:5000",
    intervalMs: 1000,
    durationSeconds: 0,
    source: "plant-feed-sim",
    alarms: true,
    quiet: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${flag} needs a value`);
      return value;
    };
    if (flag === "--url") options.url = next();
    else if (flag === "--interval") options.intervalMs = Number(next());
    else if (flag === "--duration") options.durationSeconds = Number(next());
    else if (flag === "--source") options.source = next();
    else if (flag === "--no-alarms") options.alarms = false;
    else if (flag === "--quiet") options.quiet = true;
    else throw new Error(`Unknown option ${flag}`);
  }
  if (!Number.isFinite(options.intervalMs) || options.intervalMs < 100) {
    throw new Error("--interval must be at least 100 ms");
  }
  if (!Number.isFinite(options.durationSeconds) || options.durationSeconds < 0) {
    throw new Error("--duration must be zero or more seconds");
  }
  options.url = options.url.replace(/\/+$/u, "");
  return options;
}

// ── Plant model ────────────────────────────────────────────────────────────

/**
 * Analog tags: [name, description, unit, setpoint, noise, processArea?].
 * Loop numbers follow the area convention the operations screen groups by
 * (1xxx Prep, 2xxx Extraction, 3xxx Refinery, 4xxx Utilities, 5xxx Meal).
 * Receiving has no number range in that convention, so those tags carry an
 * explicit processArea.
 */
const ANALOGS = [
  // Receiving
  ["WT-0110", "Truck Scale Weight", "lb", 78500, 400, "Receiving"],
  ["FT-0120", "Receiving Leg Rate", "bu/h", 14800, 300, "Receiving"],
  ["MT-0130", "Inbound Bean Moisture", "%", 12.8, 0.15, "Receiving"],
  ["LT-0140", "Bean Silo 1 Level", "%", 71, 0.2, "Receiving"],
  ["LT-0141", "Bean Silo 2 Level", "%", 46, 0.2, "Receiving"],
  ["LT-0142", "Bean Silo 3 Level", "%", 88, 0.2, "Receiving"],
  ["TT-0150", "Bean Silo 1 Cable Temp", "degF", 61, 0.3, "Receiving"],
  ["FT-0160", "Dryer Bean Feed Rate", "t/h", 118, 2.5, "Receiving"],
  ["TT-0165", "Bean Dryer Plenum Temp", "degF", 182, 1.5, "Receiving"],
  ["DPT-0170", "Receiving Baghouse dP", "inH2O", 4.1, 0.15, "Receiving"],
  // Prep
  ["FT-1010", "Day Bin to Prep Feed Rate", "t/h", 104, 1.8],
  ["LT-1020", "Day Bin Level", "%", 64, 0.3],
  ["TT-1110", "Conditioner Outlet Temp", "degF", 162, 1.2],
  ["MT-1115", "Conditioned Bean Moisture", "%", 10.4, 0.1],
  ["IT-1210", "Cracking Mill 1 Current", "A", 96, 2.2],
  ["IT-1211", "Cracking Mill 2 Current", "A", 93, 2.2],
  ["DPT-1310", "Dehulling Aspirator dP", "inH2O", 6.3, 0.2],
  ["IT-1410", "Flaking Mill 1 Current", "A", 141, 3],
  ["IT-1411", "Flaking Mill 2 Current", "A", 138, 3],
  ["IT-1412", "Flaking Mill 3 Current", "A", 144, 3],
  ["ZT-1420", "Flake Thickness", "mil", 12.5, 0.2],
  ["TT-1510", "Flake to Extractor Temp", "degF", 148, 1],
  // Extraction / DT
  ["FT-2010", "Flake Feed to Extractor", "t/h", 98, 1.6],
  ["FT-2020", "Fresh Hexane to Extractor", "gpm", 212, 3],
  ["TT-2030", "Extractor Solvent Temp", "degF", 138, 0.8],
  ["PT-2040", "Extractor Vapor Pressure", "inH2O", -0.42, 0.04],
  ["LT-2050", "Extractor Bed Depth", "in", 34, 0.4],
  ["AT-2060", "Full Miscella Oil Content", "%", 27.5, 0.3],
  ["FT-2110", "Sparge Steam to DT", "lb/h", 9600, 140],
  ["TT-2140", "DT Dome Temperature", "degF", 166, 0.9],
  ["TT-2150", "DT Meal Discharge Temp", "degF", 221, 1.1],
  ["LT-2160", "DT Bottom Tray Level", "%", 58, 0.6],
  ["PT-2210", "First Effect Evaporator Vacuum", "inHg", 14.2, 0.15],
  ["TT-2220", "Oil Stripper Bottoms Temp", "degF", 232, 1],
  ["FT-2230", "Crude Oil to Storage Flow", "gpm", 71, 1.2],
  ["AT-2310", "Mineral Oil Vent LEL", "%LEL", 6, 0.6],
  ["TT-2320", "Vent Condenser Outlet Temp", "degF", 84, 0.7],
  ["LT-2330", "Solvent Work Tank Level", "%", 62, 0.3],
  // Refinery
  ["FT-3010", "Crude Oil Feed Flow", "gpm", 68, 1],
  ["FT-3020", "Caustic Dosing Flow", "gph", 41, 0.8],
  ["TT-3030", "Neutralizer Mix Temp", "degF", 158, 0.8],
  ["IT-3110", "Refining Centrifuge Current", "A", 118, 2],
  ["PT-3120", "Centrifuge Back Pressure", "psig", 62, 0.9],
  ["FT-3130", "Wash Water Flow", "gpm", 9.5, 0.2],
  ["PT-3210", "Vacuum Dryer Pressure", "mmHg", 48, 0.8],
  ["LT-3310", "Bleaching Clay Hopper Level", "%", 54, 0.3],
  ["TT-3320", "Bleacher Temperature", "degF", 226, 1],
  ["PT-3330", "Bleacher Vacuum", "mmHg", 52, 0.8],
  ["DPT-3340", "Bleach Filter dP", "psid", 18, 0.5],
  ["TT-3410", "Deodorizer Temperature", "degF", 482, 1.2],
  ["PT-3420", "Deodorizer Absolute Pressure", "mmHg", 2.6, 0.08],
  ["FT-3430", "Deodorizer Stripping Steam", "lb/h", 1150, 22],
  ["TT-3440", "RBD Oil Cooler Outlet Temp", "degF", 104, 0.8],
  ["FT-3250", "RBD Oil to Storage Flow", "gpm", 63, 1],
  ["LT-3510", "RBD Oil Tank 1 Level", "%", 57, 0.15],
  ["LT-3511", "RBD Oil Tank 2 Level", "%", 33, 0.15],
  // Utilities
  ["PT-4010", "Boiler Steam Header Pressure", "psig", 151, 1.2],
  ["FT-4020", "Boiler Steam Flow", "klb/h", 61, 1],
  ["LT-4030", "Boiler Drum Level", "in", 0.2, 0.25],
  ["AT-4040", "Boiler Stack O2", "%", 3.4, 0.1],
  ["FT-4050", "Natural Gas to Boiler", "kscfh", 74, 1.2],
  ["TT-4110", "Cooling Tower Supply Temp", "degF", 82, 0.4],
  ["TT-4120", "Cooling Tower Return Temp", "degF", 97, 0.5],
  ["PT-4130", "Cooling Water Header Pressure", "psig", 54, 0.6],
  ["PT-4210", "Instrument Air Pressure", "psig", 104, 0.7],
  ["AT-4220", "Instrument Air Dew Point", "degF", -38, 0.6],
  ["JT-4310", "Plant Power Demand", "kW", 4380, 45],
  ["LT-4410", "Fire Water Tank Level", "%", 97, 0.05],
  ["FT-4510", "Wastewater to Treatment", "gpm", 46, 1.4],
  ["AT-4520", "Wastewater pH", "pH", 7.3, 0.05],
  // Meal
  ["TT-5010", "Meal Dryer Outlet Temp", "degF", 196, 1.1],
  ["TT-5020", "Meal Cooler Outlet Temp", "degF", 96, 0.8],
  ["MT-5030", "Meal Moisture", "%", 12.1, 0.1],
  ["IT-5110", "Hammer Mill 1 Current", "A", 212, 4],
  ["IT-5120", "Hammer Mill 2 Current", "A", 206, 4],
  ["AT-5130", "Meal Protein", "%", 47.6, 0.12],
  ["FT-5210", "Meal to Storage Rate", "t/h", 77, 1.3],
  ["LT-5310", "Meal Bin 1 Level", "%", 61, 0.25],
  ["LT-5311", "Meal Bin 2 Level", "%", 38, 0.25],
  ["DPT-5410", "Meal Baghouse dP", "inH2O", 3.6, 0.12],
  ["WT-5510", "Meal Loadout Scale Weight", "lb", 51200, 250],
  ["FT-5520", "Hull Pellet Rate", "t/h", 6.8, 0.2],
];

/** Motor run states: [name, description, processArea?]. */
const MOTORS = [
  ["M-0121", "Receiving Leg", "Receiving"],
  ["M-0161", "Dryer Feed Conveyor", "Receiving"],
  ["M-0166", "Dryer Burner Fan", "Receiving"],
  ["M-1011", "Prep Feed Conveyor"],
  ["M-1111", "Conditioner Drive"],
  ["M-1211", "Cracking Mill 1"],
  ["M-1212", "Cracking Mill 2"],
  ["M-1311", "Dehulling Aspirator Fan"],
  ["M-1411", "Flaking Mill 1"],
  ["M-1412", "Flaking Mill 2"],
  ["M-1413", "Flaking Mill 3"],
  ["M-2011", "Extractor Drive"],
  ["M-2021", "Fresh Solvent Pump"],
  ["M-2111", "DT Main Drive"],
  ["M-2231", "Crude Oil Pump"],
  ["M-2311", "Vent Fan"],
  ["M-3011", "Crude Feed Pump"],
  ["M-3111", "Refining Centrifuge"],
  ["M-3341", "Bleach Filter Pump"],
  ["M-3251", "RBD Oil Pump"],
  ["M-4011", "Boiler Feedwater Pump A"],
  ["M-4012", "Boiler Feedwater Pump B"],
  ["M-4111", "Cooling Tower Fan 1"],
  ["M-4112", "Cooling Tower Fan 2"],
  ["M-4211", "Air Compressor A"],
  ["M-5111", "Hammer Mill 1"],
  ["M-5121", "Hammer Mill 2"],
  ["M-5211", "Meal Drag Conveyor"],
];

/**
 * Scripted upsets. Each repeats every `periodSeconds`, starting at
 * `offsetSeconds`, and lasts `activeSeconds`. While active the tag is driven
 * past its limit and an alarm is open; afterwards the alarm is cleared.
 */
const UPSETS = [
  {
    tag: "TT-2140",
    alarmName: "TAH-2140",
    severity: "high",
    message: "DT dome temperature high",
    limit: 176,
    excursion: 181,
    processArea: "Extraction",
    periodSeconds: 150,
    offsetSeconds: 20,
    activeSeconds: 45,
  },
  {
    tag: "LT-3310",
    alarmName: "LAL-3310",
    severity: "medium",
    message: "Bleaching clay hopper level low",
    limit: 20,
    excursion: 16,
    processArea: "Refinery",
    periodSeconds: 210,
    offsetSeconds: 60,
    activeSeconds: 70,
  },
  {
    tag: "M-5121",
    alarmName: "XA-5121",
    severity: "critical",
    message: "Hammer Mill 2 tripped on overload",
    motorStops: true,
    processArea: "Meal",
    periodSeconds: 300,
    offsetSeconds: 110,
    activeSeconds: 40,
  },
];

// ── Simulation ─────────────────────────────────────────────────────────────

function createPlant() {
  const state = new Map(ANALOGS.map(([name, , , setpoint]) => [name, setpoint]));
  const overrides = new Map();
  const stopped = new Set();
  let scans = 0;

  function step() {
    for (const [name, , , setpoint, noise] of ANALOGS) {
      const target = overrides.get(name) ?? setpoint;
      const current = state.get(name);
      // Mean-reverting walk: a first-order pull toward the target plus noise.
      const next = current + (target - current) * 0.12 + (Math.random() - 0.5) * noise;
      state.set(name, next);
    }
  }

  function scan(timestamp) {
    step();
    // Units and descriptions are metadata the store keeps, so they are sent
    // on the first scan and then once a minute for a restarted server.
    const withMetadata = scans % 60 === 0;
    scans++;
    const tags = [];
    for (const [name, description, unit, , , processArea] of ANALOGS) {
      const tag = { name, value: Number(state.get(name).toFixed(3)), quality: "good", timestamp };
      if (withMetadata) {
        tag.unit = unit;
        tag.description = description;
        if (processArea) tag.processArea = processArea;
      }
      tags.push(tag);
    }
    for (const [name, description, processArea] of MOTORS) {
      const tag = { name, value: !stopped.has(name), quality: "good", timestamp };
      if (withMetadata) {
        tag.description = description;
        if (processArea) tag.processArea = processArea;
      }
      tags.push(tag);
    }
    return tags;
  }

  return { scan, state, overrides, stopped, tagCount: ANALOGS.length + MOTORS.length };
}

// ── HTTP ───────────────────────────────────────────────────────────────────

function createClient(baseUrl, apiKey) {
  async function post(path, body) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(10_000),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { status: response.status, payload };
  }
  return { post };
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const apiKey = process.env.SCADA_API_KEY;
  if (!apiKey) {
    throw new Error("Set SCADA_API_KEY to a key with tags.ingest, alarms.ingest and alarms.clear");
  }

  const plant = createPlant();
  const client = createClient(options.url, apiKey);
  const stats = {
    scans: 0,
    scanFailures: 0,
    tagsAccepted: 0,
    tagsRejected: 0,
    alarmsRaised: 0,
    alarmsCleared: 0,
    alarmFailures: 0,
    slowestScanMs: 0,
    totalScanMs: 0,
  };
  const openAlarms = new Map();
  const startedAt = Date.now();
  let stopping = false;
  let lastReport = startedAt;

  const say = (message) => {
    if (!options.quiet) console.log(`[${new Date().toISOString()}] ${message}`);
  };

  say(`feeding ${plant.tagCount} tags to ${options.url} every ${options.intervalMs} ms`);

  async function driveUpsets(elapsedSeconds, timestamp) {
    for (const upset of UPSETS) {
      const phase = (elapsedSeconds - upset.offsetSeconds) % upset.periodSeconds;
      const active = elapsedSeconds >= upset.offsetSeconds && phase < upset.activeSeconds;
      const open = openAlarms.get(upset.tag);

      if (active && !open) {
        if (upset.motorStops) plant.stopped.add(upset.tag);
        else plant.overrides.set(upset.tag, upset.excursion);
        // An alarm id identifies one occurrence. The correlation engine
        // refuses an id it has already seen, so every raise gets a new one.
        const id = `${upset.alarmName}:${Date.now()}`;
        const alarm = {
          id,
          name: upset.alarmName,
          tagId: upset.tag,
          processArea: upset.processArea,
          severity: upset.severity,
          message: upset.message,
          timestamp,
        };
        if (!upset.motorStops) {
          alarm.value = upset.excursion;
          alarm.limit = upset.limit;
        }
        const result = await client.post("/api/alarm-correlation/alarms", { alarms: [alarm] });
        if (result.status === 200 && result.payload?.ingested === 1) {
          openAlarms.set(upset.tag, id);
          stats.alarmsRaised++;
          say(`alarm raised ${id} (${upset.severity})`);
        } else {
          stats.alarmFailures++;
          say(`alarm raise failed for ${upset.alarmName}: HTTP ${result.status}`);
        }
      } else if (!active && open) {
        plant.stopped.delete(upset.tag);
        plant.overrides.delete(upset.tag);
        const result = await client.post(
          `/api/alarm-correlation/alarms/${encodeURIComponent(open)}/clear`,
        );
        if (result.status === 200) {
          stats.alarmsCleared++;
          say(`alarm cleared ${open}`);
        } else {
          stats.alarmFailures++;
          say(`alarm clear failed for ${open}: HTTP ${result.status}`);
        }
        // A failed clear is not retried forever: the entry is dropped so the
        // next occurrence can be raised.
        openAlarms.delete(upset.tag);
      }
    }
  }

  async function tick() {
    const tickStarted = Date.now();
    const timestamp = new Date(tickStarted).toISOString();
    const elapsedSeconds = (tickStarted - startedAt) / 1000;

    try {
      if (options.alarms) await driveUpsets(elapsedSeconds, timestamp);
      const result = await client.post("/api/v2/tags/ingest", {
        source: options.source,
        tags: plant.scan(timestamp),
      });
      stats.scans++;
      if (result.status === 200) {
        stats.tagsAccepted += result.payload?.accepted ?? 0;
        stats.tagsRejected += result.payload?.rejected?.length ?? 0;
      } else {
        stats.scanFailures++;
        say(`scan refused: HTTP ${result.status} ${JSON.stringify(result.payload)?.slice(0, 200)}`);
      }
    } catch (error) {
      stats.scans++;
      stats.scanFailures++;
      say(`scan failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    const took = Date.now() - tickStarted;
    stats.totalScanMs += took;
    stats.slowestScanMs = Math.max(stats.slowestScanMs, took);

    if (tickStarted - lastReport >= 60_000) {
      lastReport = tickStarted;
      say(
        `${stats.scans} scans, ${stats.scanFailures} failed, ` +
          `${stats.alarmsRaised} alarms raised, ${stats.alarmsCleared} cleared`,
      );
    }
  }

  async function finish() {
    // Leave no alarm open that this run raised.
    for (const id of openAlarms.values()) {
      try {
        await client.post(`/api/alarm-correlation/alarms/${encodeURIComponent(id)}/clear`);
        stats.alarmsCleared++;
      } catch {
        stats.alarmFailures++;
      }
    }
    const summary = {
      seconds: Math.round((Date.now() - startedAt) / 1000),
      tagsPerScan: plant.tagCount,
      ...stats,
      meanScanMs: stats.scans > 0 ? Number((stats.totalScanMs / stats.scans).toFixed(1)) : 0,
    };
    delete summary.totalScanMs;
    console.log(JSON.stringify(summary));
    process.exitCode = stats.scanFailures > 0 || stats.alarmFailures > 0 ? 1 : 0;
  }

  process.on("SIGINT", () => {
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  // A fixed schedule measured from the start, so a slow scan does not push
  // every later scan back.
  let scanNumber = 0;
  while (!stopping) {
    await tick();
    scanNumber++;
    if (options.durationSeconds > 0 && Date.now() - startedAt >= options.durationSeconds * 1000) {
      break;
    }
    const nextAt = startedAt + scanNumber * options.intervalMs;
    const wait = Math.max(0, nextAt - Date.now());
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  await finish();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
