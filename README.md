# GeoFS Flight Data HUD

A Tampermonkey userscript that adds a speedometer and flight data panel to [GeoFS](https://www.geo-fs.com/), the browser flight simulator. It works in both GeoFS 4 and GeoFS 3.9.

## Two views

- **Simple** (default): a small panel with speed, altitude, temperature, Mach, a size slider and the speed boost.
- **Full:** everything below.

Switch with the button at the top of the HUD. Your choice is remembered.

## Features

- **Speedometer** with a dial that rescales itself, from taxiing to orbital speeds
- **True airspeed, indicated airspeed or ground speed**, one click apart
- **Every unit at once:** mph, knots, km/h, m/s, ft/s, ft/min, km/s, mi/s, Mach and % of light speed
- **Mach number and speed regime**, from subsonic to orbital speeds
- **Flight data:** altitude, height above ground, vertical speed, heading, pitch, bank, angle of attack, G-load, throttle, temperature (°C, °F or K) and dynamic pressure
- **Session records:** top speed, Mach, altitude and G-load
- **Assists, each with its own switch:** attitude hold, crash guard, autopilot on any aircraft, and a speed boost that climbs to any target speed you type and holds it, or keeps accelerating if you leave the target empty
- Drag it, resize it or collapse it. Your layout is remembered.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Open [geofs-flight-data-hud.user.js](https://raw.githubusercontent.com/ribhavkaul/geofs-flight-data-hud/main/geofs-flight-data-hud.user.js) and click **Install**.
3. If you have an older version of this HUD, turn it off in Tampermonkey.
4. Start flying in [GeoFS 4](https://www.geo-fs.com/geofs.php) or [GeoFS 3.9](https://3.geo-fs.com/geofs.php).

## Why GeoFS 4 looks slower than 3.9

GeoFS stores a speed value called `kias`. In 3.9 it holds true airspeed, but in 4 it holds indicated airspeed, which drops as the air gets thinner. At 65,000 ft, the same Mach 3 flight reads about 1,740 knots in 3.9 and 500 knots in 4.

The SR-71 accelerates about the same in both versions; only the reading changed. This HUD shows true airspeed by default, so the numbers match across versions.

## Good to know

- Mach uses the International Standard Atmosphere. GeoFS lets the air keep getting colder above 36,000 ft, so its own Mach gauge reads higher than the HUD at high altitude.
- GeoFS is multiplayer. Other pilots can see you using the speed boost.
- The assists change how the aircraft flies. Crash guard and autopilot start on, and attitude hold starts off. For a display only, turn them all off in the Full view.

## Credits

Created by [Ribhav Kaul](https://github.com/ribhavkaul), with code written with Claude. Not affiliated with GeoFS.
