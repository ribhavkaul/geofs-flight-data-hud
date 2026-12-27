// ==UserScript==
// @name         GeoFS Flight Data HUD
// @namespace    https://github.com/ribhavkaul/geofs-flight-data-hud
// @version      38.3
// @description  Speedometer and flight data HUD for GeoFS 3.9 and 4, with a small Simple view and a Full view: speed in every common unit, Mach, altitude, attitude, G and records.
// @author       Ribhav Kaul
// @match        https://geo-fs.com/geofs.php*
// @match        https://*.geo-fs.com/geofs.php*
// @run-at       document-end
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // =====================================================================
    // Constants
    // =====================================================================
    const MS_TO_KNOTS = 1.943844;
    const KNOTS_TO_MS = 0.514444;
    const M_TO_FT = 3.28084;
    const FT_TO_M = 0.3048;
    const LIGHT_SPEED_MS = 299792458;
    const SEA_LEVEL_DENSITY = 1.225;    // kg/m^3

    // Attitude hold
    const STEER_DEADZONE = 0.02;        // control deflection that counts as steering
    const HOLD_DELAY_S = 0.08;          // wait after steering stops before holding
    const HOLD_FADE_S = 0.15;           // fade-in time, so the hold never yanks
    const HOLD_DAMPING = 12;            // 1/s, how quickly rotation is stopped
    const HOLD_ALIGN = 2.4;             // 1/s, how quickly velocity follows the nose

    // Speed boost
    const BOOST_GROWTH = 0.35;          // speed gain per second (e^0.35, about +42%)
    const BOOST_MIN_MS = 250;
    const BOOST_REACH_S = 8;            // a target speed is reached in about this long, or sooner
    const BOOST_BRAKE = 2.5;            // 1/s, how quickly speed drops when switched off
    const BOOST_BRAKE_S = 4;            // slowing down takes about this long at most
    const NUMBER_LIMIT_MS = 1e150;      // JavaScript overflows when GeoFS squares anything larger
    const BOOST_FLOOR_M = 150;          // levels off at this height instead of hitting the ground

    // Not quite zero: GeoFS divides by these when something touches the ground.
    const MIN_RESPONSE = 1e-6;

    // factor converts from m/s
    const UNITS = [
        { id: 'mph', label: 'MPH', factor: 2.236936 },
        { id: 'kts', label: 'KTS', factor: MS_TO_KNOTS },
        { id: 'kmh', label: 'KM/H', factor: 3.6 },
        { id: 'ms', label: 'M/S', factor: 1 },
        { id: 'fps', label: 'FT/S', factor: M_TO_FT },
        { id: 'fpm', label: 'FT/MIN', factor: M_TO_FT * 60 },
        { id: 'kms', label: 'KM/S', factor: 0.001 },
        { id: 'mis', label: 'MI/S', factor: 0.000621371 },
        { id: 'mach', label: 'MACH', factor: null },            // depends on altitude
        { id: 'c', label: '% LIGHT', factor: 100 / LIGHT_SPEED_MS }
    ];

    const SOURCES = [
        { id: 'tas', label: 'TRUE', title: 'True airspeed: real speed through the air' },
        { id: 'ias', label: 'IAS', title: 'Indicated airspeed: lower than true airspeed at altitude' },
        { id: 'gs', label: 'GROUND', title: 'Ground speed: horizontal speed over the ground' }
    ];

    const TEMP_UNITS = [ // convert from kelvin
        { id: 'C', suffix: '\u00b0C', from: k => k - 273.15 },
        { id: 'F', suffix: '\u00b0F', from: k => (k - 273.15) * 1.8 + 32 },
        { id: 'K', suffix: ' K', from: k => k }
    ];

    const REGIMES = [
        { below: 0.3, label: 'Subsonic (low)', color: '#22d3ee' },
        { below: 0.8, label: 'Subsonic', color: '#38bdf8' },
        { below: 1.2, label: 'Transonic', color: '#fbbf24' },
        { below: 5, label: 'Supersonic', color: '#fb923c' },
        { below: 10, label: 'Hypersonic', color: '#f87171' },
        { below: 25, label: 'High hypersonic', color: '#c084fc' },
        { below: Infinity, label: 'Orbital speeds', color: '#e879f9' }
    ];

    // =====================================================================
    // Saved settings
    // =====================================================================
    const STORE_KEY = 'geofs_flight_data_hud';
    const settings = {
        view: 'simple', unit: 'mph', tempUnit: 'C', source: 'tas', scale: 1, left: null, top: null,
        target: null, // boost target: { value, unit }, or null for no limit
        collapsed: false, openUnits: true, openFlight: true, openRecords: false, openAssists: true,
        hold: false, noCrash: true, autopilot: true
    };

    function loadSettings() {
        try {
            Object.assign(settings, JSON.parse(localStorage.getItem(STORE_KEY)) || {});
        } catch (e) { /* storage unavailable or damaged: use defaults */ }
        if (!UNITS.some(u => u.id === settings.unit)) settings.unit = 'mph';
        if (!SOURCES.some(s => s.id === settings.source)) settings.source = 'tas';
        if (settings.view !== 'full') settings.view = 'simple';
        if (!TEMP_UNITS.some(t => t.id === settings.tempUnit)) settings.tempUnit = 'C';
        const t = settings.target;
        if (!t || !(t.value > 0) || !Number.isFinite(t.value) || !UNITS.some(u => u.id === t.unit)) settings.target = null;
        settings.scale = clamp(Number(settings.scale) || 1, 0.5, 1.5);
    }

    function saveSettings() {
        try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
    }

    // =====================================================================
    // Small helpers
    // =====================================================================
    function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
    function num(v, fallback) { return typeof v === 'number' && Number.isFinite(v) ? v : fallback; }
    function length3(v) { return Math.hypot(v[0], v[1], v[2]); }
    function finite3(v) { return !!v && [0, 1, 2].every(i => Number.isFinite(v[i])); }

    // Always write in place, so GeoFS keeps its own reference to the vector.
    function write3(target, x, y, z) { target[0] = x; target[1] = y; target[2] = z; }

    function formatNumber(n, decimals) {
        if (!Number.isFinite(n)) return '--';
        const abs = Math.abs(n);
        if (abs >= 1e12) return n.toExponential(2).replace('e+', 'e');
        if (abs >= 1e7) return (n / 1e6).toFixed(1) + 'M';
        if (decimals === undefined) {
            if (abs === 0) decimals = 0;
            else if (abs < 0.01) decimals = 6;
            else if (abs < 10) decimals = 2;
            else decimals = 0;
        }
        const text = n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: false });
        return /^-0(\.0+)?$/.test(text) ? text.slice(1) : text;
    }

    // =====================================================================
    // Atmosphere: International Standard Atmosphere up to 84.8 km
    // =====================================================================
    const ISA_LAYERS = [ // base altitude (m), base temperature (K), lapse rate (K/m)
        [0, 288.15, -0.0065], [11000, 216.65, 0], [20000, 216.65, 0.001],
        [32000, 228.65, 0.0028], [47000, 270.65, 0], [51000, 270.65, -0.0028],
        [71000, 214.65, -0.002]
    ];

    function isaTemperature(altM) {
        const h = clamp(altM, -1000, 84852);
        let layer = ISA_LAYERS[0];
        for (const candidate of ISA_LAYERS) if (h >= candidate[0]) layer = candidate;
        return layer[1] + layer[2] * (h - layer[0]);
    }

    function speedOfSound(altM) { return Math.sqrt(1.4 * 287.053 * isaTemperature(altM)); }

    // =====================================================================
    // Reading the simulator. Everything here works on GeoFS 3.9 and 4.
    // =====================================================================
    function sim() { return window.geofs; }
    function aircraft() { return sim() && sim().aircraft && sim().aircraft.instance; }
    function isPaused() {
        const g = sim();
        return !!g.pause || (typeof g.isPaused === 'function' && !!g.isPaused());
    }
    function gameVersion() { return String((sim() && sim().version) || '?'); }

    // Rows of the aircraft's orientation: [right, forward, up], each as [east, north, up].
    function worldFrame(ac) {
        try {
            const frame = ac.object3d.getWorldFrame();
            return finite3(frame[0]) && finite3(frame[1]) && finite3(frame[2]) ? frame : null;
        } catch (e) { return null; }
    }

    function airDensity() {
        const atmosphere = window.weather && window.weather.atmosphere;
        return num(atmosphere && atmosphere.airDensityAtAltitude, SEA_LEVEL_DENSITY);
    }

    function readFlightData() {
        const ac = aircraft();
        const values = (sim().animation && sim().animation.values) || {};
        const d = {};

        d.altM = num(values.altitudeMeters, num(values.altitude, 0) * FT_TO_M);

        // True airspeed. GeoFS calls it "ktas"; "kias" means true airspeed in 3.9
        // but indicated airspeed in 4, so it can't be used as a stand-in.
        d.tas = num(ac.trueAirSpeed, num(values.ktas, 0) * KNOTS_TO_MS);
        d.gs = num(ac.groundSpeed, num(values.groundSpeedKnt, 0) * KNOTS_TO_MS);
        d.density = airDensity();
        d.ias = parseFloat(gameVersion()) >= 4 && Number.isFinite(values.kias)
            ? values.kias * KNOTS_TO_MS
            : d.tas * Math.sqrt(Math.max(0, d.density) / SEA_LEVEL_DENSITY);

        d.mach = d.tas / speedOfSound(d.altM);
        d.vsFpm = num(values.verticalSpeed, 0);
        d.aglFt = num(values.haglFeet, NaN);
        d.heading = num(values.heading360, NaN);
        d.g = num(values.loadFactor, NaN);
        d.aoa = num(values.aoa, NaN);
        d.throttle = num(values.smoothThrottle, num(values.throttle, NaN));
        d.dynamicPressure = 0.5 * d.density * d.tas * d.tas;

        const frame = worldFrame(ac);
        const deg = 180 / Math.PI;
        d.pitch = frame ? Math.asin(clamp(frame[1][2], -1, 1)) * deg : NaN;
        d.bank = frame ? Math.atan2(-frame[0][2], frame[2][2]) * deg : NaN;
        return d;
    }

    function inUnit(ms, unit, altM) {
        return unit.factor === null ? ms / speedOfSound(altM) : ms * unit.factor;
    }

    // =====================================================================
    // Assists: attitude hold, speed boost, crash guard, autopilot
    // =====================================================================
    const STEERING_ACTIONS = ['left', 'right', 'up', 'down', 'rudderLeft', 'rudderRight'];
    const boost = { mode: 'off', speed: 0, entrySpeed: 0, target: null, rate: 0 };
    let holdStrength = 0;
    let secondsSinceSteer = 0;
    let lastPhysicsTime = 0;
    let lastAircraftId = null;
    let lastGoodVelocity = null;
    let lastGoodPlace = null;           // [latitude, longitude, altitude in m, heading]
    let guarded = null;                 // aircraft whose limits are currently changed

    function isSteering() {
        const c = window.controls || {};
        const states = c.states || {};
        if (STEERING_ACTIONS.some(action => states[action])) return true;
        // After a key is released, 3.9 leaves the control where it was and 4 eases it
        // back slowly, so in keyboard mode only pressed keys count as steering.
        if (c.mode === 'keyboard') return false;
        return ['roll', 'pitch', 'yaw'].some(axis => Math.abs(num(c[axis], 0)) > STEER_DEADZONE);
    }

    // Clears leftover keyboard deflection, so the aircraft doesn't lurch when the hold ends.
    function centerKeyboardControls() {
        const c = window.controls;
        if (c && c.mode === 'keyboard') c.roll = c.rawPitch = c.yaw = 0;
    }

    function applyLimits(ac) {
        if (settings.autopilot) {
            ac.hasAutopilot = true;
            if (ac.definition) ac.definition.hasAutopilot = true;
        }

        const wanted = settings.noCrash || boost.mode !== 'off';
        if (guarded && (guarded.ac !== ac || guarded.definition !== ac.definition || !wanted)) {
            delete guarded.ac.crash;    // uncovers GeoFS's own crash method again
            guarded = null;
        }
        if (wanted && !guarded) {
            guarded = { ac, definition: ac.definition };
            ac.crash = function () {};
        }
    }

    // Scales how strongly forces move (linear) and rotate (angular) the aircraft:
    // 1 is normal, near 0 ignores them. GeoFS recalculates air forces every frame, so
    // resisting them by editing velocities alone doesn't hold an attitude.
    let response = null;

    function setResponse(body, linear, angular) {
        linear = Math.max(MIN_RESPONSE, linear);
        angular = Math.max(MIN_RESPONSE, angular);
        // 4 rebuilds the world tensor from the local one; 3.9 only uses the world tensor.
        const rows = [body.m_localInvInertia, body.v_localInvInertia, body.m_worldInvInertiaTensor]
            .filter(Boolean)
            .flatMap(tensor => (Array.isArray(tensor[0]) ? tensor : [tensor]));

        // A new aircraft brings its own values; never write old ones over them.
        if (response && (response.body !== body || body.s_inverseMass !== response.writtenMass)) response = null;
        if (!response) {
            if (linear === 1 && angular === 1) return;
            response = { body, mass: body.s_inverseMass, rows: rows.map(row => [...row]) };
        }
        body.s_inverseMass = response.writtenMass = response.mass * linear;
        rows.forEach((row, i) => row.forEach((_, j) => { row[j] = response.rows[i][j] * angular; }));
        if (linear === 1 && angular === 1) response = null;
    }

    // The speed boost aims for, in m/s, or Infinity when no target is set.
    function targetSpeed() {
        const t = settings.target;
        if (!t) return Infinity;
        const unit = UNITS.find(u => u.id === t.unit);
        const ac = aircraft();
        const altM = num(ac && ac.llaLocation && ac.llaLocation[2], 0);
        return unit.factor === null ? t.value * speedOfSound(altM) : t.value / unit.factor;
    }

    // Moves the boost speed toward the target, up or down, then holds it there.
    function approachTarget(dt) {
        const target = Math.min(targetSpeed(), NUMBER_LIMIT_MS);
        if (target !== boost.target) {
            boost.target = target;
            const steps = settings.target ? Math.abs(Math.log(target / boost.speed)) : 0;
            boost.rate = Math.max(BOOST_GROWTH, steps / BOOST_REACH_S);
        }
        const step = Math.exp(boost.rate * dt);
        const next = boost.speed < target ? Math.min(target, boost.speed * step) : Math.max(target, boost.speed / step);
        if (Number.isFinite(next)) boost.speed = next;
    }

    function startBoost() {
        const ac = aircraft();
        if (!ac || !ac.rigidBody || !finite3(ac.rigidBody.v_linearVelocity)) return;
        const speed = length3(ac.rigidBody.v_linearVelocity);
        if (boost.mode === 'off') boost.entrySpeed = Math.max(speed, BOOST_MIN_MS);
        boost.speed = Math.max(speed, Math.min(BOOST_MIN_MS, targetSpeed()));
        boost.target = null;
        boost.mode = 'on';
    }

    function stopBoost() {
        if (boost.mode !== 'on') return;
        boost.entrySpeed = Math.min(boost.entrySpeed, boost.speed); // never speeds up to stop
        boost.rate = Math.max(BOOST_BRAKE, Math.log(boost.speed / boost.entrySpeed) / BOOST_BRAKE_S);
        boost.mode = 'braking';
    }

    function physicsStep() {
        const now = performance.now();
        const dt = clamp((now - lastPhysicsTime) / 1000, 0, 0.1);
        lastPhysicsTime = now;

        const ac = aircraft();
        const body = ac && ac.rigidBody;
        if (!body || !body.v_linearVelocity || !body.v_angularVelocity) return;

        if (ac.id !== lastAircraftId) {
            lastAircraftId = ac.id;
            holdStrength = 0;
            lastGoodVelocity = null;
            boost.mode = 'off';
            setResponse(body, 1, 1);
        }
        applyLimits(ac);
        if (isPaused() || dt === 0) return;

        const velocity = body.v_linearVelocity;
        const spin = body.v_angularVelocity;

        // Stop a single bad number from spreading into position and orientation.
        if (finite3(velocity)) lastGoodVelocity = [velocity[0], velocity[1], velocity[2]];
        else write3(velocity, ...(lastGoodVelocity || [0, 0, 0]));
        if (!finite3(spin)) write3(spin, 0, 0, 0);
        if (finite3(ac.llaLocation)) {
            lastGoodPlace = [...ac.llaLocation, num(ac.htr && ac.htr[0], 0)];
        } else if (lastGoodPlace) { // position is lost: put the aircraft back in the air
            boost.mode = 'off';
            setResponse(body, 1, 1);
            const [lat, lon, alt, heading] = lastGoodPlace;
            lastGoodPlace = null;
            sim().flyTo([lat, lon, Math.max(alt, 0) + 1500, heading, true]);
            return;
        }

        const frame = worldFrame(ac);
        if (!frame) return;
        const nose = frame[1];

        secondsSinceSteer = isSteering() ? 0 : secondsSinceSteer + dt;

        if (boost.mode !== 'off') {
            if (boost.mode === 'on') {
                approachTarget(dt);
            } else {
                boost.speed = Math.max(boost.entrySpeed, boost.speed * Math.exp(-boost.rate * dt));
            }
            const aglM = num(((sim().animation || {}).values || {}).haglFeet, Infinity) * FT_TO_M;
            const climb = Math.min(Math.max(nose[2] * boost.speed, BOOST_FLOOR_M - aglM), boost.speed);
            // When levelled off, the rest of the speed goes forward so the total stays the same.
            const slope = climb / boost.speed;
            const level = Math.hypot(nose[0], nose[1]);
            const forward = level > 1e-6 ? Math.sqrt(1 - slope * slope) / level * boost.speed : 0;
            write3(velocity, nose[0] * forward, nose[1] * forward, climb);

            // Air forces are enormous at these speeds, so ignore them and steer directly.
            setResponse(body, 0, 0);
            const c = window.controls || {};
            // Signs match normal flight; GeoFS's rotation axes are left-handed.
            const pitchRate = num(c.pitch, 0) * -0.5;
            const rollRate = num(c.roll, 0) * -1.2;
            const yawRate = num(c.yaw, 0) * 0.3;
            write3(spin,
                frame[0][0] * pitchRate + nose[0] * rollRate + frame[2][0] * yawRate,
                frame[0][1] * pitchRate + nose[1] * rollRate + frame[2][1] * yawRate,
                frame[0][2] * pitchRate + nose[2] * rollRate + frame[2][2] * yawRate);

            if (boost.mode === 'braking' && boost.speed <= boost.entrySpeed) boost.mode = 'off';
            return;
        }

        const autopilotOn = sim().autopilot && sim().autopilot.on;
        const holdAllowed = settings.hold && !autopilotOn && !ac.groundContact && secondsSinceSteer > HOLD_DELAY_S;
        holdStrength = holdAllowed ? Math.min(1, holdStrength + dt / HOLD_FADE_S) : 0;
        setResponse(body, 1, 1 - holdStrength);
        if (holdStrength === 0) return;
        centerKeyboardControls();

        const keep = Math.exp(-HOLD_DAMPING * holdStrength * dt);
        write3(spin, spin[0] * keep, spin[1] * keep, spin[2] * keep);

        const speed = length3(velocity);
        if (speed > 10) { // turn the flight path toward the nose without changing speed
            const k = 1 - Math.exp(-HOLD_ALIGN * holdStrength * dt);
            const turned = [0, 1, 2].map(i => velocity[i] * (1 - k) + nose[i] * speed * k);
            const s = speed / (length3(turned) || 1);
            write3(velocity, turned[0] * s, turned[1] * s, turned[2] * s);
        }
    }

    // =====================================================================
    // HUD
    // =====================================================================
    const HUD_ID = 'fdh-hud';
    const DIAL_START = 150, DIAL_SWEEP = 240;   // degrees, clockwise from 3 o'clock
    const ui = {};
    const textCache = new Map();
    const records = { tas: 0, mach: 0, altM: -Infinity, g: 0 };
    let dialRange = 0;
    let lastSlowUpdate = 0;

    const CSS = `
        #${HUD_ID} { position: fixed; top: 60px; left: 20px; width: 248px; z-index: 999999; box-sizing: border-box;
            transform-origin: top left; color: #e2e8f0; background: rgba(10, 16, 28, .9);
            border: 1px solid rgba(148, 163, 184, .28); border-radius: 12px; box-shadow: 0 10px 30px rgba(0, 0, 0, .5);
            font: 12px/1.35 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-variant-numeric: tabular-nums;
            user-select: none; -webkit-user-select: none; overflow: hidden; color-scheme: dark; }
        #${HUD_ID} * { box-sizing: border-box; }
        #${HUD_ID} .fdh-head { display: flex; align-items: center; gap: 8px; padding: 7px 8px 7px 12px; cursor: move;
            touch-action: none; border-bottom: 1px solid rgba(148, 163, 184, .18); font-weight: 700; letter-spacing: .08em;
            white-space: nowrap; }
        #${HUD_ID} .fdh-head small { color: #94a3b8; font-weight: 400; letter-spacing: 0; }
        #${HUD_ID} .fdh-head [data-act="view"] { margin-left: auto; font-weight: 400; letter-spacing: 0; font-size: 10px; }
        #${HUD_ID}.fdh-simple .fdh-head small { display: none; }
        #${HUD_ID} button { font: inherit; color: #cbd5e1; background: rgba(148, 163, 184, .12); cursor: pointer;
            border: 1px solid rgba(148, 163, 184, .25); border-radius: 6px; padding: 2px 8px; touch-action: manipulation; }
        #${HUD_ID} button:hover { background: rgba(148, 163, 184, .24); }
        #${HUD_ID} button:focus-visible { outline: 2px solid #38bdf8; outline-offset: 1px; }
        #${HUD_ID} button[aria-pressed="true"] { background: #0369a1; border-color: #38bdf8; color: #fff; }
        #${HUD_ID} .fdh-dial { display: block; width: 100%; }
        #${HUD_ID} .fdh-top { padding: 4px 12px 9px; }
        #${HUD_ID} .fdh-row { display: flex; gap: 6px; }
        #${HUD_ID} .fdh-row button { flex: 1; }
        #${HUD_ID} .fdh-mach { display: flex; justify-content: space-between; align-items: baseline; margin: 0 0 8px; }
        #${HUD_ID} .fdh-mach b { font-size: 17px; }
        #${HUD_ID} details { border-top: 1px solid rgba(148, 163, 184, .18); padding: 0 12px; }
        #${HUD_ID} summary { cursor: pointer; padding: 5px 0; color: #94a3b8; font-size: 11px; letter-spacing: .06em; }
        #${HUD_ID} .fdh-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1px 14px; padding-bottom: 7px; }
        #${HUD_ID} .fdh-cell { display: flex; justify-content: space-between; gap: 6px; white-space: nowrap; }
        #${HUD_ID} .fdh-cell span { color: #94a3b8; }
        #${HUD_ID} .fdh-cell.fdh-on span, #${HUD_ID} .fdh-cell.fdh-on b { color: #7dd3fc; }
        #${HUD_ID} .fdh-cell b { font-weight: 600; }
        #${HUD_ID} .fdh-inline { padding: 0 5px; margin-right: -6px; border-radius: 4px; font-weight: 600; line-height: 1.25; color: #7dd3fc; }
        #${HUD_ID} .fdh-stack { display: grid; gap: 4px; padding-bottom: 8px; }
        #${HUD_ID} .fdh-stack button { display: flex; justify-content: space-between; width: 100%; }
        #${HUD_ID} .fdh-boost[aria-pressed="true"] { background: #b91c1c; border-color: #f87171; }
        #${HUD_ID} label { display: flex; align-items: center; gap: 8px; color: #94a3b8; }
        #${HUD_ID} input[type=range] { flex: 1; min-width: 0; accent-color: #38bdf8; }
        #${HUD_ID} .fdh-body { overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
        #${HUD_ID}.fdh-simple { width: 210px; }
        #${HUD_ID}.fdh-simple .fdh-body, #${HUD_ID}:not(.fdh-simple) .fdh-mini { display: none; }
        #${HUD_ID} .fdh-mini { padding: 8px 14px 11px; }
        #${HUD_ID} .fdh-mini small { display: block; color: #94a3b8; font-size: 10px; }
        #${HUD_ID} .fdh-mini b { font-size: 20px; line-height: 1.2; }
        #${HUD_ID} .fdh-mini p { margin: 0 0 5px; }
        #${HUD_ID} .fdh-mini .fdh-speed { display: flex; justify-content: space-between; align-items: flex-end; }
        #${HUD_ID} .fdh-mini .fdh-speed button { font-size: 10px; font-weight: 700; color: #38bdf8; }
        #${HUD_ID} .fdh-mini .fdh-speed button[data-act="temp"] { font-size: 13px; padding: 1px 6px; }
        #${HUD_ID} .fdh-mini .fdh-tools { border-top: 1px solid rgba(148, 163, 184, .18); margin-top: 7px; padding-top: 7px; }
        #${HUD_ID} .fdh-target { display: flex; align-items: center; justify-content: space-between; gap: 6px; color: #94a3b8; }
        #${HUD_ID} .fdh-target input { flex: 1; min-width: 0; width: 60px; margin: 0; padding: 2px 6px; font: inherit; text-align: right;
            color: #f8fafc; background: rgba(148, 163, 184, .12); border: 1px solid rgba(148, 163, 184, .35); border-radius: 5px;
            user-select: text; -webkit-user-select: text; }
        #${HUD_ID} .fdh-target input:focus { outline: 2px solid #38bdf8; outline-offset: 0; }
        #${HUD_ID} .fdh-mini .fdh-target { font-size: 10px; margin-bottom: 7px; }
        #${HUD_ID} .fdh-mini label { justify-content: space-between; font-size: 10px; }
        #${HUD_ID} .fdh-mini label b { font-size: 10px; font-weight: 400; }
        #${HUD_ID} .fdh-mini input[type=range] { display: block; width: 100%; margin: 3px 0 8px; }
        #${HUD_ID} .fdh-mini .fdh-boost { width: 100%; padding: 5px; font-size: 10px; font-weight: 700;
            background: #0369a1; border-color: #38bdf8; color: #fff; }
        #${HUD_ID} .fdh-mini .fdh-boost[aria-pressed="true"] { background: #b91c1c; border-color: #f87171; }
        #${HUD_ID}.fdh-collapsed .fdh-body, #${HUD_ID}.fdh-collapsed .fdh-mini { display: none; }
        #${HUD_ID}.fdh-collapsed .fdh-head { border-bottom: 0; }
    `;

    function cell(id, label, title) {
        return `<div class="fdh-cell" id="fdh-c-${id}"${title ? ` title="${title}"` : ''}><span>${label}</span><b data-out="${id}">--</b></div>`;
    }

    function dialPoint(angleDeg, radius) {
        const a = angleDeg * Math.PI / 180;
        return [(110 + radius * Math.cos(a)).toFixed(2), (100 + radius * Math.sin(a)).toFixed(2)];
    }

    function dialMarkup() {
        const [x1, y1] = dialPoint(DIAL_START, 84);
        const [x2, y2] = dialPoint(DIAL_START + DIAL_SWEEP, 84);
        const arc = `M ${x1} ${y1} A 84 84 0 1 1 ${x2} ${y2}`;
        let ticks = '';
        for (let i = 0; i <= 20; i++) {
            const angle = DIAL_START + DIAL_SWEEP * i / 20;
            const major = i % 4 === 0;
            const [ax, ay] = dialPoint(angle, 77);
            const [bx, by] = dialPoint(angle, major ? 69 : 73);
            ticks += `<line x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}" stroke="${major ? '#cbd5e1' : '#64748b'}" stroke-width="${major ? 1.6 : 1}"/>`;
            if (major) {
                const [tx, ty] = dialPoint(angle, 57);
                ticks += `<text data-tick="${i / 4}" x="${tx}" y="${ty}" text-anchor="middle" dominant-baseline="central" font-size="9" fill="#94a3b8"></text>`;
            }
        }
        return `<svg class="fdh-dial" viewBox="0 8 220 142" role="img" aria-label="Speedometer">
            <path d="${arc}" fill="none" stroke="rgba(148,163,184,.2)" stroke-width="7" stroke-linecap="round"/>
            <path data-el="arc" d="${arc}" pathLength="100" fill="none" stroke="#38bdf8" stroke-width="7" stroke-dasharray="0 200"/>
            ${ticks}
            <text data-out="main" x="110" y="100" text-anchor="middle" dominant-baseline="central" font-size="27" font-weight="700" fill="#f8fafc">0</text>
            <text data-out="mainUnit" x="110" y="124" text-anchor="middle" font-size="11" fill="#94a3b8"></text>
        </svg>`;
    }

    function section(key, title, body) {
        return `<details data-section="${key}"${settings[key] ? ' open' : ''}><summary>${title}</summary>${body}</details>`;
    }

    function buildHud() {
        ['geofs-custom-side-hud', HUD_ID, HUD_ID + '-css'].forEach(id => {
            const old = document.getElementById(id);
            if (old) old.remove();
        });

        const style = document.createElement('style');
        style.id = HUD_ID + '-css';
        style.textContent = CSS;
        document.head.appendChild(style);

        const root = document.createElement('div');
        root.id = HUD_ID;
        root.innerHTML = `
            <div class="fdh-head"><span>FLIGHT DATA</span><small title="GeoFS version">v${gameVersion().replace(/[^\w.]/g, '')}</small>
                <button data-act="view" title="Switch between the Simple and Full views"></button>
                <button data-act="collapse" aria-label="Collapse or expand the HUD"></button></div>
            <div class="fdh-mini">
                <p class="fdh-speed"><span><small>SPEED</small><b data-out="sSpeed" style="color:#4ade80">0</b></span>
                    <button data-act="unit" title="Change the unit" data-out="sUnit"></button></p>
                <p class="fdh-speed"><span><small>ALTITUDE</small><b data-out="sAlt" style="color:#facc15">0</b> FT</span>
                    <span><small>TEMP</small><button data-act="temp" title="Change the temperature unit" data-out="sTemp">--</button></span></p>
                <p><small>SPEED REGIME</small><b data-out="sMach" style="color:#fb7185">MACH 0.00</b><small data-out="sRegime"></small></p>
                <div class="fdh-tools">
                    <label>HUD SCALE <b data-out="sScale"></b></label>
                    <input type="range" min="0.5" max="1.5" step="0.05" value="${settings.scale}" aria-label="HUD scale">
                    <div class="fdh-target" title="Speed the boost climbs to and holds. Leave it empty for no limit."><span>TARGET</span><input type="text" inputmode="decimal" data-target placeholder="no limit" aria-label="Target speed"><span data-target-unit></span></div>
                    <button class="fdh-boost" data-act="boost" title="Accelerates to the target speed, or without limit if none is set">SPEED BOOST: <b data-boost style="font-size:10px"></b></button>
                </div>
            </div>
            <div class="fdh-body">
                <div class="fdh-top">
                    ${dialMarkup()}
                    <div class="fdh-mach"><b data-out="machMain">MACH 0.00</b><span data-out="regime"></span></div>
                    <div class="fdh-row">
                        ${SOURCES.map(s => `<button data-source="${s.id}" title="${s.title}">${s.label}</button>`).join('')}
                        <button data-act="unit" title="Change the main unit" data-out="unitButton"></button>
                    </div>
                </div>
                ${section('openUnits', 'ALL UNITS', `<div class="fdh-grid">${UNITS.map(u => cell('u-' + u.id, u.label)).join('')}</div>`)}
                ${section('openFlight', 'FLIGHT', `<div class="fdh-grid">
                    ${cell('altFt', 'ALT FT')}${cell('altM', 'ALT M')}
                    ${cell('agl', 'AGL FT', 'Height above the ground')}${cell('vs', 'V/S FPM', 'Vertical speed, feet per minute')}
                    ${cell('hdg', 'HEADING')}${cell('pitch', 'PITCH')}
                    ${cell('bank', 'BANK')}${cell('aoa', 'AOA', 'Angle of attack')}
                    ${cell('g', 'G-LOAD')}${cell('thr', 'THROTTLE')}
                    <div class="fdh-cell" title="Standard-atmosphere temperature, used for Mach. Click the value to change the unit."><span>TEMP</span><button class="fdh-inline" data-act="temp" data-out="temp">--</button></div>${cell('q', 'Q KPA', 'Dynamic pressure')}
                </div>`)}
                ${section('openRecords', 'SESSION RECORDS', `<div class="fdh-grid">
                    ${cell('rSpeed', 'SPEED', 'Highest true airspeed, in the main unit')}${cell('rMach', 'MACH')}
                    ${cell('rAlt', 'ALT FT')}${cell('rG', 'G-LOAD')}
                </div><div class="fdh-stack"><button data-act="reset">Reset records</button></div>`)}
                ${section('openAssists', 'ASSISTS', `<div class="fdh-stack">
                    <button data-toggle="hold" title="Holds the nose steady when you stop steering"><span>Attitude hold</span><b></b></button>
                    <button data-toggle="noCrash" title="Ignores crashes"><span>Crash guard</span><b></b></button>
                    <button data-toggle="autopilot" title="Enables autopilot on aircraft that lack it"><span>Autopilot anywhere</span><b></b></button>
                    <div class="fdh-target" title="Speed the boost climbs to and holds. Leave it empty for no limit."><span>Target speed</span><input type="text" inputmode="decimal" data-target placeholder="no limit" aria-label="Target speed"><span data-target-unit></span></div>
                    <button class="fdh-boost" data-act="boost" title="Accelerates to the target speed, or without limit if none is set"><span>Speed boost</span><b data-boost></b></button>
                    <label>Size <input type="range" min="0.5" max="1.5" step="0.05" value="${settings.scale}" aria-label="HUD size"><b data-out="scale"></b></label>
                </div>`)}
            </div>`;
        document.body.appendChild(root);

        ui.root = root;
        ui.arc = root.querySelector('[data-el="arc"]');
        ui.targets = [...root.querySelectorAll('[data-target]')];
        ui.targetUnits = [...root.querySelectorAll('[data-target-unit]')];
        ui.boost = [...root.querySelectorAll('[data-boost]')];
        ui.sliders = [...root.querySelectorAll('input[type=range]')];
        ui.ticks = [...root.querySelectorAll('[data-tick]')];
        ui.out = {};
        root.querySelectorAll('[data-out]').forEach(el => { ui.out[el.dataset.out] = el; });

        wireHud(root);
        refreshButtons();
        applyLayout();
    }

    // Only touches the page when the text really changed.
    function setText(name, text) {
        if (textCache.get(name) === text) return;
        textCache.set(name, text);
        ui.out[name].textContent = text;
    }

    function applyLayout() {
        const root = ui.root;
        root.style.transform = `scale(${settings.scale})`;
        const header = root.querySelector('.fdh-head').getBoundingClientRect();
        const wantedLeft = settings.left === null ? window.innerWidth - header.width - 90 : settings.left;
        const wantedTop = settings.top === null ? 60 : settings.top;
        root.style.left = clamp(wantedLeft, 0, Math.max(0, window.innerWidth - header.width)) + 'px';
        root.style.top = clamp(wantedTop, 0, Math.max(0, window.innerHeight - header.height)) + 'px';
        const room = window.innerHeight - parseFloat(root.style.top) - header.height - 10;
        root.querySelector('.fdh-body').style.maxHeight = Math.max(120, room / settings.scale) + 'px';
        const percent = Math.round(settings.scale * 100) + '%';
        setText('scale', percent);
        setText('sScale', percent);
        ui.sliders.forEach(slider => { slider.value = settings.scale; });
    }

    function refreshButtons() {
        const root = ui.root;
        const simple = settings.view === 'simple';
        root.classList.toggle('fdh-collapsed', settings.collapsed);
        root.classList.toggle('fdh-simple', simple);
        root.querySelector('[data-act="view"]').textContent = simple ? 'Full' : 'Simple';
        root.querySelector('[data-act="collapse"]').textContent = settings.collapsed ? '+' : '\u2013';
        root.querySelectorAll('[data-source]').forEach(b => b.setAttribute('aria-pressed', b.dataset.source === settings.source));
        root.querySelectorAll('[data-toggle]').forEach(b => {
            const on = !!settings[b.dataset.toggle];
            b.setAttribute('aria-pressed', on);
            b.lastElementChild.textContent = on ? 'ON' : 'OFF';
        });
        UNITS.forEach(u => root.querySelector('#fdh-c-u-' + u.id).classList.toggle('fdh-on', u.id === settings.unit));
        const unitLabel = UNITS.find(u => u.id === settings.unit).label;
        setText('unitButton', unitLabel);
        setText('sUnit', unitLabel);
        ui.targetUnits.forEach(el => { el.textContent = unitLabel; });
        showTarget();
        dialRange = 0;
    }

    function altitudeNow() { return num(aircraft() && aircraft().llaLocation && aircraft().llaLocation[2], 0); }

    // Shows the target in the current unit. The typed value is kept, so changing units loses nothing.
    function showTarget() {
        const t = settings.target;
        let text = '';
        if (t) {
            const unit = UNITS.find(u => u.id === settings.unit);
            const value = t.unit === settings.unit ? t.value : inUnit(targetSpeed(), unit, altitudeNow());
            text = String(t.unit === settings.unit ? value : +value.toPrecision(6));
        }
        ui.targets.forEach(input => { if (input !== document.activeElement) input.value = text; });
    }

    function wireTarget(input) {
        // Typing here must not also fly the plane.
        ['keydown', 'keyup', 'keypress'].forEach(type => input.addEventListener(type, e => {
            e.stopPropagation();
            if (type === 'keydown' && (e.key === 'Enter' || e.key === 'Escape')) {
                if (e.key === 'Escape') input.dataset.cancel = '1';
                input.blur();
            }
        }));
        input.addEventListener('blur', () => {
            const text = input.value.replace(/[\s,]/g, '');
            const value = Number(text);
            if (!input.dataset.cancel) {
                if (text === '' || value === 0) settings.target = null;
                else if (value > 0 && Number.isFinite(value) && text !== input.dataset.before) settings.target = { value, unit: settings.unit };
                saveSettings();
            }
            delete input.dataset.cancel;
            showTarget();
        });
        input.addEventListener('focus', () => { input.dataset.before = input.value; input.select(); });
    }

    function wireHud(root) {
        ui.targets.forEach(wireTarget);
        root.addEventListener('click', e => {
            const button = e.target.closest('button');
            if (!button) return;
            const { act, source, toggle } = button.dataset;
            if (source) settings.source = source;
            if (toggle) settings[toggle] = !settings[toggle];
            if (act === 'collapse') settings.collapsed = !settings.collapsed;
            if (act === 'view') settings.view = settings.view === 'simple' ? 'full' : 'simple';
            if (act === 'unit') {
                const choices = settings.view === 'simple' ? UNITS.slice(0, 4) : UNITS;
                settings.unit = choices[(choices.findIndex(u => u.id === settings.unit) + 1) % choices.length].id;
            }
            if (act === 'temp') {
                settings.tempUnit = TEMP_UNITS[(TEMP_UNITS.findIndex(t => t.id === settings.tempUnit) + 1) % TEMP_UNITS.length].id;
                lastSlowUpdate = 0;
            }
            if (act === 'reset') Object.assign(records, { tas: 0, mach: 0, altM: -Infinity, g: 0 });
            if (act === 'boost') { if (boost.mode === 'on') stopBoost(); else startBoost(); }
            saveSettings();
            refreshButtons();
            if (act === 'view' || act === 'collapse') applyLayout();
            button.blur(); // so Space and Enter go back to flying
        });

        root.querySelectorAll('details').forEach(d => d.addEventListener('toggle', () => {
            settings[d.dataset.section] = d.open;
            saveSettings();
        }));

        ui.sliders.forEach(slider => {
            slider.addEventListener('input', () => { settings.scale = Number(slider.value); applyLayout(); });
            slider.addEventListener('change', () => { saveSettings(); slider.blur(); });
        });

        // Keep clicks and scrolling on the HUD from also moving the game camera.
        ['mousedown', 'touchstart', 'wheel', 'dblclick'].forEach(type =>
            root.addEventListener(type, e => e.stopPropagation(), { passive: true }));

        const head = root.querySelector('.fdh-head');
        let drag = null;
        head.addEventListener('pointerdown', e => {
            if (e.button !== 0 || e.target.closest('button')) return;
            const rect = root.getBoundingClientRect();
            drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
            head.setPointerCapture(e.pointerId);
        });
        head.addEventListener('pointermove', e => {
            if (!drag) return;
            settings.left = e.clientX - drag.dx;
            settings.top = e.clientY - drag.dy;
            applyLayout();
        });
        const endDrag = () => {
            if (!drag) return;
            drag = null;
            settings.left = parseFloat(root.style.left);
            settings.top = parseFloat(root.style.top);
            saveSettings();
        };
        head.addEventListener('pointerup', endDrag);
        head.addEventListener('pointercancel', endDrag);
        window.addEventListener('resize', applyLayout);
    }

    function pickDialRange(speed) {
        if (dialRange && speed <= dialRange * 0.96 && speed >= dialRange * 0.3) return;
        const target = Math.max(speed * 1.25, 1e-6);
        const power = Math.pow(10, Math.floor(Math.log10(target)));
        const range = [1, 2, 5, 10].map(m => m * power).find(r => r >= target);
        if (range === dialRange) return;
        dialRange = range;
        ui.ticks.forEach(t => {
            const value = range * Number(t.dataset.tick) / 5;
            t.textContent = value >= 1000 ? +(value / 1000).toFixed(1) + 'k' : +value.toPrecision(3);
        });
    }

    function regimeFor(mach) { return REGIMES.find(r => mach < r.below) || REGIMES[REGIMES.length - 1]; }

    function drawSimple(d) {
        const unit = UNITS.find(u => u.id === settings.unit);
        const regime = regimeFor(d.mach);
        setText('sSpeed', formatNumber(inUnit(d.tas, unit, d.altM)));
        setText('sAlt', formatNumber(d.altM * M_TO_FT, 0));
        const temp = TEMP_UNITS.find(t => t.id === settings.tempUnit);
        setText('sTemp', formatNumber(temp.from(isaTemperature(d.altM)), 0) + temp.suffix);
        setText('sMach', 'MACH ' + formatNumber(d.mach, 2));
        setText('sRegime', regime.label.toUpperCase());
        ui.out.sRegime.style.color = regime.color;
        drawBoost();
    }

    function drawBoost() {
        const label = boost.mode === 'on' ? 'ON' : boost.mode === 'braking' ? 'SLOWING' : 'OFF';
        ui.boost.forEach(el => {
            if (el.textContent !== label) el.textContent = label;
            el.closest('button').setAttribute('aria-pressed', boost.mode !== 'off');
        });
    }

    function drawFast(d) {
        const unit = UNITS.find(u => u.id === settings.unit);
        const speed = inUnit(d[settings.source], unit, d.altM);
        const regime = regimeFor(d.mach);

        pickDialRange(speed);
        ui.arc.setAttribute('stroke-dasharray', `${(clamp(speed / dialRange, 0, 1) * 100).toFixed(2)} 200`);
        ui.arc.setAttribute('stroke', regime.color);

        setText('main', formatNumber(speed));
        setText('mainUnit', unit.label);
        setText('machMain', 'MACH ' + formatNumber(d.mach, 2));
        setText('regime', regime.label);
        ui.out.regime.style.color = regime.color;
    }

    function drawSlow(d) {
        UNITS.forEach(u => setText('u-' + u.id, formatNumber(inUnit(d[settings.source], u, d.altM))));

        const degrees = (n, places) => Number.isFinite(n) ? formatNumber(n, places) + '\u00b0' : '--';
        setText('altFt', formatNumber(d.altM * M_TO_FT, 0));
        setText('altM', formatNumber(d.altM, 0));
        setText('agl', formatNumber(d.aglFt, 0));
        setText('vs', formatNumber(d.vsFpm, 0));
        setText('hdg', Number.isFinite(d.heading) ? String(Math.round(d.heading) % 360).padStart(3, '0') + '\u00b0' : '--');
        setText('pitch', degrees(d.pitch, 1));
        setText('bank', Number.isFinite(d.bank)
            ? Math.abs(d.bank).toFixed(0) + '\u00b0' + (Math.abs(d.bank) < 0.5 ? '' : d.bank > 0 ? ' R' : ' L') : '--');
        setText('aoa', degrees(d.aoa, 1));
        setText('g', formatNumber(d.g, 2));
        setText('thr', Number.isFinite(d.throttle) ? Math.round(d.throttle * 100) + '%' : '--');
        const temp = TEMP_UNITS.find(t => t.id === settings.tempUnit);
        setText('temp', formatNumber(temp.from(isaTemperature(d.altM)), 0) + temp.suffix);
        setText('q', formatNumber(d.dynamicPressure / 1000, 1));

        const unit = UNITS.find(u => u.id === settings.unit);
        setText('rSpeed', unit.factor === null ? formatNumber(records.mach, 2) : formatNumber(records.tas * unit.factor));
        setText('rMach', formatNumber(records.mach, 2));
        setText('rAlt', formatNumber(records.altM * M_TO_FT, 0));
        setText('rG', formatNumber(records.g, 2));

        drawBoost();
    }

    function frame() {
        requestAnimationFrame(frame);
        try {
            // If GeoFS's own frame hook isn't firing, run the physics step from here.
            if (performance.now() - lastPhysicsTime > 500) physicsStep();
            if (!aircraft()) return;

            const d = readFlightData();
            if (!isPaused()) {
                records.tas = Math.max(records.tas, d.tas);
                records.mach = Math.max(records.mach, d.mach);
                records.altM = Math.max(records.altM, d.altM);
                if (Number.isFinite(d.g)) records.g = Math.max(records.g, d.g);
            }
            if (settings.collapsed) return;
            if (settings.view === 'simple') { drawSimple(d); return; }
            drawFast(d);
            const now = performance.now();
            if (now - lastSlowUpdate > 100) { lastSlowUpdate = now; drawSlow(d); }
        } catch (e) {
            if (!frame.warned) { frame.warned = true; console.warn('[Flight Data HUD]', e); }
        }
    }

    // =====================================================================
    // Start once the simulator and an aircraft have loaded
    // =====================================================================
    function start() {
        const ac = aircraft();
        if (!ac || !ac.rigidBody || !ac.object3d || !(sim().animation && sim().animation.values)) {
            setTimeout(start, 200);
            return;
        }
        loadSettings();
        buildHud();
        try { sim().api.addFrameCallback(physicsStep); } catch (e) { /* frame() covers for it */ }
        requestAnimationFrame(frame);
    }

    start();
})();
