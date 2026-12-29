# signalk-passage-briefing

Offshore passage daily briefing webapp for Signal K: a plugin that plans and reviews passages for a cruising sailing vessel.

## What it does

- Simulates the passage hourly from the boat's actual position: speed from the vessel's polar, current added, ETA percentiles for the remaining route
- Recommends sail changes hour by hour from what the crew actually did, learned from the electronic logbook
- Rates every hour on the Sereno comfort scale and flags when light air in a residual swell will be worse than a gale
- Renders one unified timeline: sail work, tacks and gybes, clock changes, territorial waters, official alerts, sky events, rain showers, hazards and synoptic front crossings in order
- Times the synoptic front crossings of the route from the GRIB run the weather provider has on board: automatic detection and tracking (work doc #50), rendered as informational timeline rows with the crossing position and expected wind shift
- Fetches bulletins, official structured alerts, global disaster events and synoptic charts for the waters the route actually crosses
- Keeps working offline: everything fetches in the online window and survives the other 23 hours from the cache
- Shows a mini summary on the chart plotter and learns from every logbook entry the crew writes
- Publishes weather warning areas as Signal K regions and notes for chartplotter apps to visualize

The plugin fetches weather along the planned route — from the server's Weather API when a provider answers, Open-Meteo otherwise; fetched online, or via a GRIB/text spool when offline offshore. It runs a step-forward isochrone simulation with a monohull comfort model, learns the crew's sail preferences from the electronic logbook, and serves a two-screen webapp: a 24-hour tactical dashboard and a strategic passage summary. See [SPEC.md](SPEC.md) for the full design.

Part of the Lille Ø offshore suite, alongside [@meri-imperiumi/signalk-energy-predictor](https://github.com/meri-imperiumi/signalk-energy-predictor) and [@meri-imperiumi/signalk-logbook](https://github.com/meri-imperiumi/signalk-logbook).

## Data sources

### Signal K

- `navigation.course.activeRoute` — the route being sailed; wins over the last briefed route when the cron/oneshot fetch window opens
- `navigation.position` — vessel position for the conditions-here empty state and position-only bulletin filtering
- `network.internet.state` — connectivity gating (weather, bulletins and backfill only fetch while `online` or `metered`)
- `navigation.state`, `electrical.batteries.house.capacity.stateOfCharge` — state machine inputs (moored/anchored/sailing, publication windows)
- `polars.activePolar`, `polars.performanceFactor` — the canonical polar resource consumed for boat speed (falls back to a bundled default table)
- Resources API — route geometries and polar tables
- History API (on board) — wind/attempt snapshots for the sail-event backfill
- Published tile paths — `navigation.briefing.generatedAt` / `.route` / `.hasNew` / `.comfort` drive the plotter-extension tile (`.acknowledgedAt` is writable to clear the NEW badge)
- `logentries` resource API (for example [signalk-logbook](https://github.com/meri-imperiumi/signalk-logbook)) — crewed sail events (reefs, sail changes) that train the preference matrix; any provider implementing the resource contract works
- [signalk-ships-time](https://github.com/meri-imperiumi/signalk-ships-time) — `environment.time.timezoneOffset` / `.timezoneRegion`, the vessel's published timezone: briefing stamps render in ship's time when available (the offset rides on every stamp), falling back to UTC `Z` when nothing is published
- [signalk-watch-schedule](https://github.com/hoeken/signalk-watch-schedule) — `watch.state.onWatch`, `watch.state.startedAt`, `watch.system` and `watch.schedule`: the running watch rotation. While a watch is running, planned sail changes anchor to the previous watch handover (both teams awake) instead of sunrise/sunset; boundaries are extrapolated across the forecast horizon from the rotation cycle
- [@signalk/sailsconfiguration](https://www.npmjs.com/package/@signalk/sailsconfiguration) — sail inventory used to filter free-text noise out of log entries
- Weather API (`app.weatherApi`) — waypoint forecasts from the registered provider, the preferred source (`weather_source: auto`) whenever one answers; [signalk-weather-router-plus](https://github.com/motamman/signalk-weather-router-plus) serves it from its decoded ECMWF run, so briefing numbers match what the router planned with. That source carries combined sea only: swell/wind-sea partitions, the upper-air fields behind the convective warnings and the precipitation fields behind the rain-shower episodes degrade to absent rather than being invented

### External

The Open-Meteo entries below are the fallback weather source: used when no Weather API provider answers (or `weather_source` is `open-meteo`), and the only source of the partition, upper-air and precipitation fields the Weather API providers don't publish.

- [Open-Meteo Forecast API](https://open-meteo.com/en/docs) — surface wind, gusts, MSL pressure, CAPE, precipitation (hourly rate and probability) and the pressure-layer fields behind the K-index (best-match model)
- [NOAA SWPC planetary K-index forecast](https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json) — geomagnetic activity behind the aurora advisories
- [JPL SBDB query API](https://ssd-api.jpl.nasa.gov/doc/sbdb_query.html) — comet brightness parameters (M1/K1) behind the Sky Notes comets
- [CelesTrak](https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=tle) — two-line elements for the crewed stations (ISS, Tiangong); bright satellite passes are propagated locally from the fetched TLEs with SGP4, gated to nautical night, clear sky and a 15° haze line. The same service's per-catalog queries (`gp.php?CATNR=…`) supply the current elements of decaying satellites named by Space-Track's reentry predictions
- [NOAA TGFTP radiofax tree](https://tgftp.nws.noaa.gov/fax/) and the [BoM difacs charts](http://www.bom.gov.au/difacs/) — synoptic surface-analysis charts per METAREA zone (work doc #11), per the schedule in [otherfax.txt](https://tgftp.nws.noaa.gov/fax/otherfax.txt)
- [UKHO Admiralty MSI API](https://msi.admiralty.co.uk/) — structured NAVAREA navigational warnings for the resolved zone; the third rung of the GMDSS bulletin fetch ladder (TGFTP raw text, WMO GMDSS portal, then UKHO MSI JSON) and also accepted verbatim as a `bulletin_urls` source
- [GDACS RSS](https://www.gdacs.org/xml/rss.xml) — EU JRC global disaster alerts (earthquakes, tropical cyclones, floods, volcanic activity), filtered route-relative by alert level and corridor distance: they ride the unified passage timeline and publish as georeferenced chart notes (work doc #22)
- [Open-Meteo Marine API](https://open-meteo.com/en/docs) — NOAA GFS-Wave 0.25° combined sea/wind sea/swell partitions, and Météo-France SMOC surface currents
- NOAA TGFTP (`tgftp.nws.noaa.gov`) — raw METAREA bulletin text for the resolved GMDSS zone's station (e.g. `FQPS01 NFFN` for XIV). For METAREA IV, configure zone 4 with `FZNT02 KNHC` for the tropical Atlantic including the Caribbean (HSFAT2) and `FZNT01 KWBC` for the northern forecast (HSFAT1). Use separate station entries.
- WMO GMDSS portal (`wwmiws.wmo.int`) — per-zone bulletin downloads when no configured station answers
- api.weather.gov product API — US High Seas Forecast texts (default `bulletin_urls`: HSF NP/EP1/EP2); extra sources can be added via the `bulletin_urls` configuration (plain text or api.weather.gov product URLs; UKHO MSI JSON works too)
- [Space-Track](https://www.space-track.org) — TIP (Trajectory Impact Prediction) messages, the only machine-readable source of satellite reentry predictions; needs a free account configured in the plugin, without which the reentry watch stays off. The predicted decay is refined on board with the object's CelesTrak elements and the vessel-visible geometry (fireball at night, sunlit smoke streak by day) computed from the propagator and the sky, not taken from the message
- [Launch Library 2](https://thespacedevs.com/llapi) — upcoming rocket launches with pad coordinates (no account); the briefing names only launches whose twilight geometry would make the plume visible from the vessel's position

All external fetches are online-gated and cached to the plugin data directory, so the last payloads survive the offline hours.

## Telling the plugin about your hull

With the boat's hull known, the comfort model upgrades from the calibrated heuristic to researched physics: Jensen, Mansour & Olsen's (2004) closed-form seakeeping estimates drive the hourly motion rating, the acceleration is weighted with the ISO 2631-1 motion-sickness curve before the comfort bands see it, and every hour carries an RMS roll figure flagged against the crew-action limits (4° — deck work still possible; 0.2 g — tasks and seasickness). Roll also votes in the comfort tier: ≥ 5° RMS caps the hour at Sporty, ≥ 9° at Rough, ≥ 13° at Miserable — vertical acceleration alone cannot see a boat rolling its guts out in a beam sea, which is exactly how the worst days happen. Without the hull the hour falls back to the older encounter-period model — same scale, coarser physics.

The boat's own Signal K data wins: anything published under `design.*` (beam, waterline length, canoe draught, displacement — the Vessel Base Data page) is used as-is. The plugin settings only fill what the boat does not publish, and what nobody provides stays missing — the Data Sources checklist carries a "Hull description" row showing which numbers are grounded, which are missing, and which motion kernel is therefore judging your hours. Two notes on meanings: the draught the model wants is the **canoe-body draught** (bare hull, no keel or rudder — not the maximum draft on the data plate), and displacement should be the boat **as she sails**, not the empty brochure figure.

What to enter, and how to get it:

- **Waterline length** (`waterline_length_m`) — from the builder's specifications; [sailboatdata.com](https://sailboatdata.com) carries most designs. A boat that doesn't publish it falls back to her overall length as a coarse stand-in; a number here overrides both.
- **Hull beam** (`hull_beam_m`) — specifications, or a tape measure amidships.
- **Canoe-body draught** (`hull_canoe_draft_m`) — the hardest of the four: the immersion of the bare hull. Class documents or lines plans state it; otherwise a depth-sounder reading alongside (checked against a charted depth) and a look at where the boot stripe sits gets you close. For a long-keeler it is typically a bit over half the maximum draft.
- **Displacement** (`hull_displacement_kg`) — the specification's light-ship weight, but prefer the figure for the boat as she actually sails: registered tonnage, or light ship plus tanks, gear and the anchor locker's ambitions. A 10 % error here moves the result far less than a missing number does.
- **Roll natural period** (`hull_roll_period_s`) — the one that unlocks roll, and measurable in two minutes at the still dock: push the shrouds or swing crew weight side to side, time at least five full roll cycles rail-to-rail, and divide seconds by cycles; repeat until two tries agree. Heavy full-keel cruisers typically roll at 4–5 seconds. With this entered, the per-hour RMS roll, the deck-work flags and the roll vote in the comfort tier all come alive — it is the boat telling the model her own mind, and it beats the alternative (a metacentric height from stability papers, which the IMO's period formula then misreads for heavy full-keelers) hands down.
- **Metacentric height GM** (`hull_gm_m`) — only if you have stability documentation; the roll period above is easier and better. Signal K publishes neither, so these two settings are the only sources.
- **Acceleration evaluation point** (`hull_accel_point_m`) — where the crew actually sits, in meters forward of amidships; the after cockpit is around −2. Default 0.
- **Hull type** (`hull_type`) — leave empty for the monohulls this model is built for; a known catamaran or trimaran is told honestly that the motion numbers do not apply rather than being judged by the wrong physics.

All roll figures are model estimates — right within a band, not instrument readings — and the standing caveat of every forecast applies: the seas a forecast grid describes are open-ocean seas; what an archipelago does to them is the skipper's knowledge, not the model's.

## Pairing with Weather Router Plus

[signalk-weather-router-plus](https://github.com/motamman/signalk-weather-router-plus) plans the passage: isochrone routing against the vessel's polar on the ECMWF open-data run it keeps decoded on disk, with map overlays, tides and currents. Activate the route it publishes to the Resources API, and this plugin briefs it — `navigation.course.activeRoute` wins over the last briefed route at the next fetch window, and with `weather_source: auto` (the default) the briefing reads its forecasts from the router's Weather API provider. One forecast on board, planner and briefing in agreement: the router for planning and visualization, the briefing for the underway daily routine (comfort, sail changes, bulletins, energy).

## Pairing with Watch Schedule

[signalk-watch-schedule](https://github.com/hoeken/signalk-watch-schedule) runs the crew's watch rotation and publishes it under `watch.*`. When a watch is running, this plugin reads the schedule at app load and moves planned sail changes (reefs, canvas work) to the *previous* watch handover — the moment both teams are awake on deck — rather than sunrise/sunset; tacks and gybes stay at their tactical times, since course work can't wait for a handover. The watch boundary wins over sunlight. Without a running watch, canvas work anchors to the next sunrise/sunset. Webapp-side only: no configuration, and the briefing works unchanged when the plugin is absent.

## Pairing with GRIB Downloader and Weather Provider

[signalk-grib-downloader](https://github.com/meri-imperiumi/signalk-grib-downloader) fetches GRIB runs for the boat's area (default boat-centered, or a box you draw) and [signalk-grib-weather-provider](https://github.com/macjl/signalk-grib-weather-provider) decodes them into grid caches. When a cached run reaches the boat's waters, the briefing detects the synoptic fronts, troughs and pressure centres in it, tracks each feature through the forecast steps (first ~5 days), and times the crossings of the boat's *scheduled* position — the same simulation the webapp runs — as 🌬 informational timeline rows pinned to the crossing point. Runs carrying 850 hPa fields (GFS via the downloader's default fetch) type the fronts cold, warm or stationary with the thermal front parameter method; pressure-only runs still give troughs and wind-shift fronts. This is an automatic analysis, not a forecaster's chart: it finds roughly half of the fronts a professional analysis draws, so the rows never raise alerts and the official synoptic charts remain the authoritative picture. The Data Sources checklist reports what the analysis stands on — run freshness, step window, the waters covered, typing method and crossing count — so an empty result reads as the weather's truth rather than a breakage. Everything degrades quietly: no provider caches, no run reaching the boat, or missing fields simply narrow the result. Configuration: `fronts_enabled`, `fronts_cache_root`.

## Acknowledgments

The comfort model and the whole idea of "what will each departure actually feel like" come from SV Sabado's [passage-weather](https://github.com/sailing12388/passage-weather) ensemble departure planner by Ray Hendricks. Ours is a modified Sereno comfort scale, not a direct copy: the thresholds and the encounter-period motion math are adapted for a monohull (heel and waterline-pitch resonance instead of catamaran beam-roll and bridgedeck slam), the tier names with their meanings are our own — Champagne, Easy, Sporty, Rough, Miserable — and the slatting penalty (light air over a residual swell snap-rolling the boat, which raw acceleration scores as calm) is a vector upstream lacks entirely; a catamaran slats far less, and few models bother with light-air discomfort. The ISO 2631-1 comfort bands complete the model.

## License

EUPL-1.2
