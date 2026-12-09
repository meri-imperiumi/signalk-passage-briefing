const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const pluginFactory = require("../plugin/index.js");

/**
 * Mock Signal K app following the signalk-internet test pattern.
 */
function createMockApp() {
  let status = "";
  const errors = [];
  const subscriptions = [];
  const deltaHandlers = [];
  const putHandlers = {};
  const publishedDeltas = [];
  const defaultMetadata = [];
  const resourceProviders = [];
  const mounts = [];
  const routes = [];
  const dataDir = mkdtempSync(join(tmpdir(), "passage-plugin-"));
  return {
    selfId: "urn:mrn:imo:mmsi:123456789",
    debug: () => {},
    error: (message) => errors.push(message),
    setPluginStatus: (s) => {
      status = s;
    },
    getPluginStatus: () => status,
    getDataDirPath: () => dataDir,
    subscriptionmanager: {
      subscribe: (subscription, _unsub, _onError, onDelta) => {
        subscriptions.push(subscription);
        deltaHandlers.push(onDelta);
      },
    },
    handleMessage: (_source, delta) => publishedDeltas.push(delta),
    setDefaultMetadata: (path, value) => {
      defaultMetadata.push({ path, value });
      return Promise.resolve(true);
    },
    registerResourceProvider: (provider) => resourceProviders.push(provider),
    registerPutHandler: (context, path, handler) => {
      putHandlers[path] = { context, handler };
    },
    use: (prefix, handler) => mounts.push({ prefix, handler }),
    router: {
      get(path, handler) {
        routes.push({ method: "get", path, handler });
      },
      post(path, handler) {
        routes.push({ method: "post", path, handler });
      },
    },
    dataDir,
    getStatus: () => status,
    getErrors: () => errors,
    getSubscriptions: () => subscriptions,
    getDeltaHandlers: () => deltaHandlers,
    getRoutes: () => routes,
    getPutHandlers: () => putHandlers,
    getPublishedDeltas: () => publishedDeltas,
    getDefaultMetadata: () => defaultMetadata,
    getResourceProviders: () => resourceProviders,
    getMounts: () => mounts,
  };
}

describe("plugin", () => {
  test("has correct metadata and the spec configuration schema", () => {
    const app = createMockApp();
    const plugin = pluginFactory(app);
    assert.equal(plugin.id, "signalk-passage-briefing");
    assert.ok(plugin.name);
    assert.ok(plugin.description);

    const properties = plugin.schema.properties;
    assert.equal(properties.motoring_tws_threshold.default, 3.5);
    assert.equal(properties.drift_mode_enabled.default, true);
    assert.equal(properties.motor_fuel_l_per_hour.default, 1.8);
    assert.equal(properties.waterline_length_m.default, 0);
    assert.ok(properties.spool_directory);
    assert.equal(properties.k_heel.default, 0.35);
    assert.equal(properties.k_pitch.default, 0.4);
  });

  test("starts, creates the sqlite store, and stops cleanly", () => {
    const app = createMockApp();
    const plugin = pluginFactory(app);
    plugin.start({});
    assert.ok(existsSync(join(app.dataDir, "passage-outlook.sqlite")));
    plugin.stop();
  });

  test("declares staleness contracts for the briefing paths at start (issue #5)", () => {
    const app = createMockApp();
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.stop();

    // The value delta publishing the contracts rides start() before
    // the first tile value: the tick republish interval equals the
    // server's 60 s default timeout, so enforcement must know the
    // contracts before it ever sees the paths go quiet
    const metaDelta = app
      .getPublishedDeltas()
      .find((d) => d.updates[0].meta?.length);
    assert.ok(metaDelta, "meta delta published");
    assert.equal(metaDelta.context, "vessels.self");
    const contracts = Object.fromEntries(
      metaDelta.updates[0].meta.map((m) => [m.path, m.value]),
    );
    for (const path of [
      "navigation.briefing.generatedAt",
      "navigation.briefing.route",
      "navigation.briefing.hasNew",
      "navigation.briefing.acknowledgedAt",
      "navigation.briefing.comfort",
      "navigation.briefing.stale",
    ]) {
      assert.deepEqual(
        contracts[path],
        { updateContract: "event" },
        `${path} is event-driven`,
      );
    }
    assert.deepEqual(contracts["navigation.briefing.ageHours"], {
      updateContract: "periodic",
      timeout: 180,
    });

    // Persisted defaults put the contracts in force before the first
    // delta and across restarts on servers with stale detection
    const persisted = app.getDefaultMetadata();
    assert.equal(persisted.length, 7);
    assert.deepEqual(
      persisted.filter((m) => m.path === "navigation.briefing.ageHours"),
      [
        {
          path: "navigation.briefing.ageHours",
          value: contracts["navigation.briefing.ageHours"],
        },
      ],
    );
  });

  test("subscribes to the state machine, active-route and energy paths", () => {
    const app = createMockApp();
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.stop();

    const [subscription] = app.getSubscriptions();
    assert.equal(subscription.context, "vessels.self");
    const paths = subscription.subscribe.map((s) => s.path);
    assert.deepEqual(paths, [
      "network.internet.state",
      "navigation.state",
      "electrical.batteries.house.capacity.stateOfCharge",
      "navigation.course.activeRoute",
      "electrical.energy.prediction.forecast.hourly",
      "environment.depth.belowSurface",
      "electrical.energy.prediction.status",
      "electrical.energy.prediction.net",
      "electrical.energy.prediction.surplus",
      "electrical.energy.prediction.surplus.from",
      "electrical.energy.prediction.surplus.to",
      "electrical.energy.prediction.timeToEmpty",
      "navigation.position",
    ]);
  });

  /** Waits until the predicate holds (refreshes span several event
   * loop turns once the physics module and synoptic fetches join the
   * here path). */
  async function waitFor(predicate, ms = 15000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (predicate()) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return predicate();
  }

  test("internet transition with no route briefs conditions here", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    const plugin = pluginFactory(app);
    plugin.start({});

    const feed = app.getDeltaHandlers()[0];
    feed({
      updates: [
        {
          values: [
            { path: "network.internet.state", value: "online" },
            { path: "navigation.state", value: "moored" },
          ],
        },
      ],
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    app.debug = (m) => console.error("DBG:", m);
    app.error = (m) => console.error("PLUGIN-ERR:", m);
    try {
      await waitFor(() => /Conditions here cached at/.test(app.getStatus()));
      assert.match(app.getStatus(), /Conditions here cached at/);
      assert.ok(
        existsSync(join(app.dataDir, "weather", "here.json")),
        "here payload cached",
      );

      // Stable repeat: re-briefs rather than dead-ending.
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });
      await waitFor(() => /Conditions here cached at/.test(app.getStatus()));
      assert.match(app.getStatus(), /Conditions here cached at/);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // No position: the here refresh degrades to a status note
    const app2 = createMockApp();
    const plugin2 = pluginFactory(app2);
    plugin2.start({});
    app2.getDeltaHandlers()[0]({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    await waitFor(
      () => app2.getErrors().some((e) => /Here refresh failed/.test(e)),
      5000,
    );
    // Failures land in the plugin error state, not the status line
    assert.match(app2.getErrors().join("\n"), /Here refresh failed/);
    plugin2.stop();

    plugin.stop();
  });

  test("explicit empty route param serves here even with an active route", () => {
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : path === "navigation.course.activeRoute"
          ? { value: { href: "/resources/routes/r1" } }
          : null;
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);

    const call = async (path, req = { query: {} }) => {
      const route = app.getRoutes().find((r) => r.path === path);
      const res = {
        code: null,
        payload: null,
        status(code) {
          this.code = code;
          return this;
        },
        json(payload) {
          this.payload = payload;
        },
      };
      await route.handler(req, res);
      return res;
    };

    return (async () => {
      // No param at all: the route being sailed wins (nothing cached,
      // so the response is the route shell for the webapp)
      let res = await call("/api/briefing");
      assert.equal(res.payload.mode, "route");
      assert.equal(res.payload.routeId, "r1");

      // Explicit ?route= (the picker's "Conditions here") selects here
      // mode even while the route is active
      res = await call("/api/briefing", { query: { route: "" } });
      assert.equal(res.payload.mode, "here");
      assert.equal(res.payload.payload, null);

      plugin.stop();
    })();
  });

  test("sail inventory: /api/sails serves the classified inventory", async () => {
    const app = createMockApp();
    const dir = app.getDataDirPath();
    mkdirSync(join(dir, "plugin-config-data"), { recursive: true });
    writeFileSync(
      join(dir, "plugin-config-data", "sailsconfiguration.json"),
      JSON.stringify({
        configuration: {
          sails: [
            { name: "Parasailor", minimumWind: 2.6, maximumWind: 12.9 },
            { name: "Main", area: 21 },
          ],
        },
      }),
    );
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const route = app.getRoutes().find((r) => r.path === "/api/sails");
    assert.ok(route, "sails route registered");
    const res = {
      code: null,
      payload: null,
      status(code) {
        this.code = code;
        return this;
      },
      json(payload) {
        this.payload = payload;
      },
    };
    await route.handler({ query: {} }, res);
    assert.equal(res.code, null);
    const parasailor = res.payload.sails.find((s) => s.name === "Parasailor");
    assert.equal(parasailor.downwind, true);
    assert.equal(parasailor.sailFamily, "parasailor");
    const main = res.payload.sails.find((s) => s.name === "Main");
    assert.equal(main.downwind, false);
    plugin.stop();
  });

  test("here mode: served from cache with mode marker and refreshed online", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req = { query: {} }) => {
      const route = app.getRoutes().find((r) => r.path === path);
      const res = {
        code: null,
        payload: null,
        status(code) {
          this.code = code;
          return this;
        },
        json(payload) {
          this.payload = payload;
        },
      };
      await route.handler(req, res);
      return res;
    };

    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });

    // Nothing cached yet: empty payload, not an error
    let res = await call("/api/briefing");
    assert.equal(res.code, null);
    assert.equal(res.payload.mode, "here");
    assert.equal(res.payload.payload, null);

    const originalFetch = globalThis.fetch;
    let forecastCalls = 0;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("/v1/forecast")) {
        forecastCalls += 1;
      }
      return mockOpenMeteo()(url, opts);
    };
    try {
      // Refresh without a route targets here mode
      res = await call("/api/briefing/refresh");
      assert.equal(res.code, null);
      assert.equal(res.payload.mode, "here");
      assert.ok(res.payload.cachedAt);
      assert.ok(forecastCalls >= 1, "forecast fetched for here mode");

      // Served with the here marker, one waypoint at the vessel
      res = await call("/api/briefing");
      assert.equal(res.code, null);
      assert.equal(res.payload.mode, "here");
      assert.equal(res.payload.stale, false);
      assert.equal(res.payload.payload.waypoints.length, 1);
      assert.equal(res.payload.payload.waypoints[0].lat, -21.1);
      assert.equal(res.payload.payload.waypoints[0].lon, -175.2);
      assert.equal(res.payload.payload.metadata.mode, "here");

      // Offline: the cache still serves
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "offline" }] },
        ],
      });
      res = await call("/api/briefing");
      assert.equal(res.code, null);
      assert.equal(res.payload.online, false);
      assert.equal(res.payload.mode, "here");
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });

      // Route briefing still wins when requested explicitly
      app.resourcesApi = {
        async getResource(resType, resId) {
          if (resType === "routes" && resId === "r1") {
            return {
              name: "Test",
              feature: {
                geometry: {
                  coordinates: [
                    [0, 0],
                    [0, 1.5],
                  ],
                },
              },
            };
          }
          throw new Error("not found");
        },
      };
      res = await call("/api/briefing/refresh", { query: { route: "r1" } });
      assert.equal(res.code, null);
      res = await call("/api/briefing", { query: { route: "r1" } });
      assert.equal(res.payload.mode, "route");
      assert.equal(res.payload.routeId, "r1");

      // The active route wins over here mode without an explicit one
      feed({
        updates: [
          {
            values: [
              {
                path: "navigation.course.activeRoute",
                value: { href: "/resources/routes/r1" },
              },
            ],
          },
        ],
      });
      res = await call("/api/briefing");
      assert.equal(res.payload.mode, "route");
      assert.equal(res.payload.routeId, "r1");
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("weather-api source: briefing reads the server Weather API provider (work doc #16)", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const RAD = Math.PI / 180;
    // WeatherData entries like a provider (weather-router-plus)
    // serves them: Signal K units, ascending steps near now so the
    // here window's 24h filter keeps them
    const step = (hours) => ({
      date: new Date(Date.now() + hours * 3600000).toISOString(),
      type: "point",
      description: `ECMWF IFS 0.25° open data, cycle test, +${hours} h`,
      wind: { speedTrue: 5.14, directionTrue: 45 * RAD, gust: 7.7 },
      outside: { pressure: 101300 },
      water: {
        waveSignificantHeight: 1,
        wavePeriod: 6,
        waveDirection: 160 * RAD,
      },
    });
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    app.weatherApi = {
      getForecasts: async (position, type, options) => {
        assert.deepEqual(position, { latitude: -21.1, longitude: -175.2 });
        assert.equal(type, "point");
        assert.ok(options.maxCount >= 24);
        return [0, 3, 6, 9, 12, 15, 18, 21, 24].map(step);
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req = { query: {} }) => {
      const route = app.getRoutes().find((r) => r.path === path);
      const res = {
        code: null,
        payload: null,
        status(code) {
          this.code = code;
          return this;
        },
        json(payload) {
          this.payload = payload;
        },
      };
      await route.handler(req, res);
      return res;
    };
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => mockOpenMeteo()(url, opts);
    try {
      await call("/api/briefing/refresh");
      const res = await call("/api/briefing");
      assert.equal(res.code, null);
      assert.equal(res.payload.mode, "here");
      assert.equal(res.payload.payload.metadata.source, "weather-api");
      assert.match(
        res.payload.payload.metadata.models[0],
        /^weather-api:ECMWF IFS/,
      );
      assert.equal(res.payload.payload.waypoints.length, 1);
      assert.equal(res.payload.payload.waypoints[0].lat, -21.1);
      const forecast = res.payload.payload.waypoints[0].forecasts[0];
      assert.equal(forecast.surface.tws, 9.99);
      assert.equal(forecast.surface.twd, 45);
      assert.equal(forecast.surface.mslp, 1013);
      // Upper air absent from the provider: degraded, not invented
      assert.equal(forecast.upperAir.cape, null);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("GRIB cycle time: schedules a catch-up refresh when the next run publishes", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const RAD = Math.PI / 180;
    // A run decoded two hours ago: fresh per the publication schedule,
    // and robust to the test machine's wall clock
    const cycleMs = Date.now() - 2 * 3600000;
    const step = (hours) => ({
      date: new Date(cycleMs + hours * 3600000).toISOString(),
      type: "point",
      description:
        "ECMWF IFS 0.25° open data, cycle " +
        new Date(cycleMs).toISOString() +
        ", +" +
        hours +
        " h",
      wind: { speedTrue: 5.14, directionTrue: 45 * RAD, gust: 7.7 },
      outside: { pressure: 101300, cloudCover: 0.6 },
      water: {
        waveSignificantHeight: 1,
        wavePeriod: 6,
        waveDirection: 160 * RAD,
      },
    });
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    // Full horizon coverage (work doc #55): a provider answering only
    // a few steps now reads as thin coverage and falls back to
    // Open-Meteo online — this test proves the weather-api path, so
    // the run carries the whole here-mode window
    app.weatherApi = {
      getForecasts: async () =>
        Array.from({ length: 17 }, (_, i) => i * 3).map(step),
    };

    // Capture the run-refresh timer without breaking the plugin's own
    // timers: scheduler-scale delays (minutes to hours — the test
    // clock may sit anywhere inside the cycle) are captured, short
    // ones pass through, and every handle is cleared in the finally
    const scheduled = [];
    const pendingTimers = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, delay, ...rest) => {
      const handle = originalSetTimeout(fn, delay, ...rest);
      pendingTimers.push(handle);
      if (delay > 5 * 60000 && delay < 24 * 3600000) {
        scheduled.push({ fn, delay, handle });
      }
      return handle;
    };

    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    // Boot scheduling from the empty cache: nothing to anchor yet
    assert.equal(scheduled.length, 0);

    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req = { query: {} }) => {
      const route = app.getRoutes().find((r) => r.path === path);
      const res = {
        code: null,
        payload: null,
        status(code) {
          this.code = code;
          return this;
        },
        json(payload) {
          this.payload = payload;
        },
      };
      await route.handler(req, res);
      return res;
    };
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("/signalk/v2/api/weather/")) {
        // Never answered: the in-process path serves this compile —
        // the stub proves the Open-Meteo fallback is NOT what ran
        throw new Error("unexpected Open-Meteo call");
      }
      return mockOpenMeteo()(url, opts);
    };
    try {
      await call("/api/briefing/refresh");
      const res = await call("/api/briefing");
      assert.equal(res.payload.payload.metadata.source, "weather-api");
      assert.equal(
        res.payload.payload.metadata.cycleTime,
        new Date(cycleMs).toISOString(),
      );

      // The catch-up refresh is scheduled at the next cycle's
      // publication: cycle + 12 h 15 m — a run decoded two hours ago
      // lands the timer ~10.25 h out
      assert.ok(scheduled.length >= 1, "a run-refresh timer was scheduled");
      const dueIn = scheduled.at(-1).delay;
      assert.ok(
        dueIn > 9.75 * 3600000 && dueIn < 10.75 * 3600000,
        `delay ${dueIn / 3600000} h ≈ cycle + 12 h 15 m`,
      );

      // Firing the timer runs the here refresh against the same
      // provider data: the compile re-runs (bulletin and synoptic
      // fetches still fail against the bare fetch stub — only the
      // weather read is proven here)
      const cachedAtBefore = res.payload.cachedAt;
      await scheduled.at(-1).fn();
      assert.ok(
        !app.getErrors().some((e) => /Weather API|weather-api/i.test(e)),
        "the scheduled refresh compiled without a weather-api failure",
      );
      const refreshed = await call("/api/briefing");
      assert.ok(
        refreshed.payload.cachedAt !== cachedAtBefore,
        "the scheduled refresh recompiled the here payload",
      );
    } finally {
      for (const handle of pendingTimers) {
        originalSetTimeout.clearTimeout?.(handle) ?? clearTimeout(handle);
      }
      globalThis.setTimeout = originalSetTimeout;
      globalThis.fetch = originalFetch;
      plugin.stop();
    }
  });

  test("ignores unrelated paths and unexpected values", () => {
    const app = createMockApp();
    const plugin = pluginFactory(app);
    plugin.start({});

    const feed = app.getDeltaHandlers()[0];
    feed({
      updates: [
        { values: [{ path: "environment.wind.speedTrue", value: 5 }] },
        { values: [{ path: "network.internet.state", value: "offline" }] },
      ],
    });
    assert.match(app.getStatus(), /started/);

    plugin.stop();
  });

  test("active route: resolved from deltas and surfaced in status and routes", async () => {
    const app = createMockApp();
    app.resourcesApi = {
      async listResources(resType) {
        if (resType === "routes") {
          return {
            r1: {
              name: "Crossing",
              feature: {
                geometry: {
                  coordinates: [
                    [0, 0],
                    [0, 1],
                  ],
                },
              },
            },
            r2: {
              name: "Other",
              feature: {
                geometry: {
                  coordinates: [
                    [0, 0],
                    [1, 0],
                  ],
                },
              },
            },
          };
        }
        return {};
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path) => {
      const route = app.getRoutes().find((r) => r.path === path);
      const res = {
        json(p) {
          this.payload = p;
        },
      };
      await route.handler({}, res);
      return res.payload;
    };

    assert.equal((await call("/api/status")).activeRouteId, null);

    // Whole-node wrapped delta form ({value: {href…}})
    feed({
      updates: [
        {
          values: [
            {
              path: "navigation.course.activeRoute",
              value: { href: "/resources/routes/r2", pointIndex: 1 },
            },
          ],
        },
      ],
    });
    assert.equal((await call("/api/status")).activeRouteId, "r2");
    const routes = await call("/api/routes");
    assert.deepEqual(
      routes.filter((r) => r.active).map((r) => r.id),
      ["r2"],
    );

    plugin.stop();

    // Leaf-wrapped form ({href: {value…}}) via getSelfPath fallback
    // on an app that has seen no delta for the path
    const app2 = createMockApp();
    app2.getSelfPath = (path) =>
      path === "navigation.course.activeRoute"
        ? { href: { value: "/signalk/v1/api/resources/routes/r1" } }
        : null;
    const plugin2 = pluginFactory(app2);
    plugin2.start({});
    plugin2.registerWithRouter(app2.router);
    const res = {
      json(p) {
        this.payload = p;
      },
    };
    await app2
      .getRoutes()
      .find((r) => r.path === "/api/status")
      .handler({}, res);
    assert.equal(res.payload.activeRouteId, "r1");

    plugin2.stop();
  });

  test("polar route: resolves the active polar, null when none", async () => {
    const TABLE = {
      kind: "polarTable",
      axes: { tws: [5.14], twa: [1.047] },
      values: { boatSpeedMatrix: [[3.29]] },
      symmetry: { portStarboardSymmetric: true },
    };
    const app = createMockApp();
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "polars" && resId === "lille-o") {
          return TABLE;
        }
        throw new Error("not found");
      },
    };
    app.getSelfPath = (path) => {
      if (path === "polars.activePolar") {
        return { value: { href: "/resources/polars/lille-o" } };
      }
      if (path === "polars.performanceFactor") {
        return { value: 0.9 };
      }
      return null;
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const route = app.getRoutes().find((r) => r.path === "/api/polar");
    const res = {
      json(payload) {
        this.payload = payload;
      },
    };
    await route.handler({}, res);
    assert.equal(res.payload.id, "lille-o");
    assert.equal(res.payload.table, TABLE);
    assert.equal(res.payload.performanceFactor, 0.9);

    // No active polar → null, not an error
    app.getSelfPath = () => null;
    const res2 = {
      json(p) {
        this.payload = p;
      },
    };
    await route.handler({}, res2);
    assert.equal(res2.payload, null);

    plugin.stop();
  });

  test("registers a status route on the plugin router", async () => {
    const app = createMockApp();
    const plugin = pluginFactory(app);
    plugin.start({});
    app.getDeltaHandlers()[0]({
      updates: [
        {
          values: [
            { path: "network.internet.state", value: "metered" },
            { path: "navigation.state", value: "sailing" },
          ],
        },
      ],
    });
    plugin.registerWithRouter(app.router);

    const route = app.getRoutes().find((r) => r.path === "/api/status");
    assert.ok(route, "status route registered");

    const res = {
      json(payload) {
        this.payload = payload;
      },
    };
    await route.handler({}, res);
    assert.equal(res.payload.state, "STANDBY_OFFSHORE");
    assert.equal(res.payload.nextCronRun, null);

    plugin.stop();
  });

  test("briefing routes: refresh caches, briefing serves the cache, offline refuses", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    // The route is active: distances serve for the active route only
    app.getSelfPath = (path) =>
      path === "navigation.course.activeRoute"
        ? { value: { href: "/resources/routes/r1" } }
        : null;
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return {
            name: "Test crossing",
            feature: {
              geometry: {
                coordinates: [
                  [0, 0],
                  [0, 1.5],
                ],
              },
            },
          };
        }
        throw new Error("not found");
      },
      async listResources(resType) {
        if (resType === "routes") {
          return {
            r1: {
              name: "Test crossing",
              feature: {
                geometry: {
                  coordinates: [
                    [0, 0],
                    [0, 1.5],
                  ],
                },
              },
            },
          };
        }
        return {};
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const routeCalls = app.getRoutes();
    const call = async (path, req) => {
      const route = routeCalls.find((r) => r.path === path);
      assert.ok(route, `${path} registered`);
      const res = {
        code: null,
        payload: null,
        status(code) {
          this.code = code;
          return this;
        },
        json(payload) {
          this.payload = payload;
        },
      };
      await route.handler(req, res);
      return res;
    };

    // No cache yet: empty payload, not an error
    let res = await call("/api/briefing", { query: { route: "r1" } });
    assert.equal(res.code, null);
    assert.equal(res.payload.payload, null);

    // Refresh refuses while offline
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "offline" }] },
      ],
    });
    res = await call("/api/briefing/refresh", { query: { route: "r1" } });
    assert.equal(res.code, 503);

    // Online: refresh fetches, caches and records the route
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      res = await call("/api/briefing/refresh", { query: { route: "r1" } });
      assert.equal(res.code, null);
      assert.equal(res.payload.cached, true);
      assert.ok(existsSync(join(app.dataDir, "weather", "latest-r1.json")));

      // The briefing now serves from cache, also after going offline
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "offline" }] },
        ],
      });
      res = await call("/api/briefing", { query: { route: "r1" } });
      assert.equal(res.code, null);
      assert.equal(res.payload.online, false);
      assert.equal(res.payload.payload.metadata.source, "api");
      assert.ok(res.payload.cachedAt);

      // Routes listing carries distances
      res = await call("/api/routes", { query: {} });
      assert.equal(res.payload.length, 1);
      assert.ok(
        res.payload[0].distanceNm > 89 && res.payload[0].distanceNm < 91,
      );

      // Unknown route briefing: empty payload, not an error
      res = await call("/api/briefing", { query: { route: "nope" } });
      assert.equal(res.code, null);
      assert.equal(res.payload.mode, "route");
      assert.equal(res.payload.payload, null);
      assert.equal(res.payload.cached, false);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("offline route refresh compiles from local GRIB (doc #55)", async () => {
    const RAD = Math.PI / 180;
    const fetchedMs = Date.now();
    const step = (hours) => ({
      date: new Date(fetchedMs + hours * 3600000).toISOString(),
      type: "point",
      description: `ECMWF IFS 0.25° open data, cycle test, +${hours} h`,
      wind: { speedTrue: 5.14, directionTrue: 45 * RAD, gust: 7.7 },
      outside: { pressure: 101300 },
      water: {
        waveSignificantHeight: 1,
        wavePeriod: 6,
        waveDirection: 160 * RAD,
      },
    });
    const route = {
      name: "Offline crossing",
      feature: {
        geometry: {
          coordinates: [
            [0, 0],
            [0, 1.5],
          ],
        },
      },
    };
    const app = createMockApp();
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return route;
        }
        throw new Error("not found");
      },
    };
    // Full horizon coverage: the local run answers what a week-long
    // request asks for
    app.weatherApi = {
      getForecasts: async () => [0, 3, 72, 144, 166].map(step),
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler(req, res);
      return res;
    };

    // Offline: the compile still runs, from the GRIB on disk
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "offline" }] },
      ],
    });
    const res = await call("/api/briefing/refresh", {
      query: { route: "r1" },
    });
    assert.equal(res.code, null);
    assert.equal(res.payload.cached, true);
    assert.equal(res.payload.offline, true);

    // The served briefing carries the offline-compile mark
    const brief = await call("/api/briefing", { query: { route: "r1" } });
    assert.equal(brief.code, null);
    assert.equal(brief.payload.payload.metadata.source, "weather-api");
    assert.equal(brief.payload.payload.metadata.offlineCompile, true);

    // Conditions-here stays online-gated (no local source for it)
    const hereRes = await call("/api/briefing/refresh", { query: {} });
    assert.equal(hereRes.code, 503);

    plugin.stop();
  });

  test("offline refresh without a local source serves the cache honestly (doc #55)", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return {
            name: "Test crossing",
            feature: {
              geometry: {
                coordinates: [
                  [0, 0],
                  [0, 1.5],
                ],
              },
            },
          };
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler(req, res);
      return res;
    };

    // Online: build a cache the offline window can fall back to
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      const onlineRes = await call("/api/briefing/refresh", {
        query: { route: "r1" },
      });
      assert.equal(onlineRes.code, null);
      const cacheFile = join(app.dataDir, "weather", "latest-r1.json");
      const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
      const fetchedAt = cached.metadata.fetchedAt;

      // Offline: no local weather source — the cache is served, the
      // cache file is not rewritten
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "offline" }] },
        ],
      });
      const res = await call("/api/briefing/refresh", {
        query: { route: "r1" },
      });
      assert.equal(res.code, null);
      assert.equal(res.payload.cached, true);
      assert.equal(res.payload.offline, true);
      assert.equal(res.payload.cachedAt, fetchedAt);
      assert.equal(
        JSON.parse(readFileSync(cacheFile, "utf8")).metadata.fetchedAt,
        fetchedAt,
      );

      // A route with neither cache nor local source: the request
      // fails, but as "cannot serve" rather than silently
      const none = await call("/api/briefing/refresh", {
        query: { route: "r2" },
      });
      assert.equal(none.code, 503);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("a route requested offline joins the next online window (doc #55)", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    const route = (name) => ({
      name,
      feature: {
        geometry: {
          coordinates: [
            [0, 0],
            [0, 1.5],
          ],
        },
      },
    });
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && (resId === "r1" || resId === "r2")) {
          return route(resId === "r1" ? "First" : "Second");
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler(req, res);
      return res;
    };

    // Offline, the crew selects a route that was never briefed
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "offline" }] },
      ],
    });
    let res = await call("/api/briefing", { query: { route: "r2" } });
    assert.equal(res.payload.payload, null);
    assert.equal(
      readFileSync(join(app.dataDir, "weather", "requested-route"), "utf8"),
      "r2",
    );

    // Back online: the oneshot briefs the requested route without
    // another tap, and the marker dissolves
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });
      await waitFor(() =>
        existsSync(join(app.dataDir, "weather", "latest-r2.json")),
      );
      await waitFor(
        () => !existsSync(join(app.dataDir, "weather", "requested-route")),
      );
      res = await call("/api/briefing", { query: { route: "r2" } });
      assert.equal(res.payload.cached, true);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("on passage: offline mosaic briefing, a new route mid-leg, and the metered window replaces it (doc #55)", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const RAD = Math.PI / 180;
    const app = createMockApp();
    const route = (name) => ({
      name,
      feature: {
        geometry: {
          coordinates: [
            [0, 0],
            [0, 1.5],
          ],
        },
      },
    });
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && (resId === "r1" || resId === "r2")) {
          return route(resId === "r1" ? "First" : "Second");
        }
        throw new Error("not found");
      },
    };
    // The corridor mosaic, as the sea trial served it: tiles near
    // the boat carry the fresh run's full slice set while mid-route
    // waypoints stop inside day 2. The plan sails over every
    // waypoint, so this answer must read as short even though its
    // best waypoint reaches two weeks.
    const fetchedMs = Date.now();
    const gribSteps = (from, to) =>
      Array.from({ length: (to - from) / 3 + 1 }, (_, i) => ({
        date: new Date(fetchedMs + (from + i * 3) * 3600000).toISOString(),
        type: "point",
        description: `GFS 0.25°, cycle test, +${from + i * 3} h`,
        wind: { speedTrue: 5.14, directionTrue: 45 * RAD, gust: 7.7 },
        outside: { pressure: 101300 },
        water: {
          waveSignificantHeight: 1,
          wavePeriod: 6,
          waveDirection: 160 * RAD,
        },
      }));
    app.weatherApi = {
      getForecasts: async (position) =>
        position.latitude < 1.0 ? gribSteps(0, 336) : gribSteps(0, 45),
    };
    const plugin = pluginFactory(app);
    plugin.start({ forecast_days: 14 });
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req = { query: {} }) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler(req, res);
      return res;
    };

    // Underway, the link is down: the crew browses r1, already
    // briefed before departure — the offline compile re-runs from
    // the GRIB on disk, mosaic and all
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "offline" }] },
      ],
    });
    let res = await call("/api/briefing/refresh", {
      query: { route: "r1" },
      method: "POST",
    });
    assert.equal(res.code, null, "offline route refresh compiles");
    res = await call("/api/briefing", { query: { route: "r1" } });
    assert.equal(res.payload.cached, true);
    const mosaic = res.payload.payload.metadata;
    assert.equal(mosaic.source, "weather-api");
    assert.equal(mosaic.offlineCompile, true);
    // Both truths recorded: the freshest waypoint reaches the full
    // grid, the worst stops inside day 2 — and the shortfall says so
    assert.ok(
      mosaic.forecastHorizonHours > 300,
      `max ${mosaic.forecastHorizonHours}`,
    );
    assert.ok(
      mosaic.forecastHorizonMinHours < 70,
      `min ${mosaic.forecastHorizonMinHours}`,
    );
    assert.ok(
      mosaic.forecastHorizonShortfallHours > 260,
      `shortfall ${mosaic.forecastHorizonShortfallHours}`,
    );

    // Mid-leg, the crew creates a second route: never briefed, the
    // webapp remembers it for the next window…
    res = await call("/api/briefing", { query: { route: "r2" } });
    assert.equal(res.payload.payload, null);
    assert.equal(
      readFileSync(join(app.dataDir, "weather", "requested-route"), "utf8"),
      "r2",
    );

    // …and one offline Update compiles it from the GRIB too. The
    // marker has done its job — a cache exists — so it dissolves
    res = await call("/api/briefing/refresh", {
      query: { route: "r2" },
      method: "POST",
    });
    assert.equal(res.code, null);
    res = await call("/api/briefing", { query: { route: "r2" } });
    assert.equal(res.payload.cached, true);
    assert.equal(res.payload.payload.metadata.offlineCompile, true);
    assert.ok(!existsSync(join(app.dataDir, "weather", "requested-route")));

    // The metered hour: the link comes up, the oneshot re-briefs
    // the last route (r2) — and the mosaic payload is replaced by
    // the fallback's uniform horizon, the crew reading real steps
    // at every waypoint again
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });
      const latest = join(app.dataDir, "weather", "latest-r2.json");
      await waitFor(() => {
        try {
          const payload = JSON.parse(readFileSync(latest, "utf8"));
          return payload.metadata.source === "api";
        } catch (_error) {
          return false;
        }
      });
      res = await call("/api/briefing", { query: { route: "r2" } });
      assert.equal(res.payload.cached, true);
      const fresh = res.payload.payload.metadata;
      assert.equal(fresh.source, "api");
      assert.equal(fresh.offlineCompile, undefined);
      // Uniform coverage: no shortfall field rides an honest answer
      assert.equal(fresh.forecastHorizonShortfallHours, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("bulletins: fetched online, filtered per route, served and spliced", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const NAVAREA = [
      "FQPS01 NFFN 011200Z AUG 26",
      "ZCZC GA14",
      "011200Z AUG 26",
      "NAVAREA XIV 114/26",
      "GALE WARNING",
      "PART 1 WARNING",
      "DEVELOPING TROUGH T1 WITH SQUALLS AND GALES WITHIN 120NM",
      "EAST OF AXIS 16S 170E TO 20S 178W TO 25S 175W.",
      "EXPECT WINDS 35 KNOTS. ROUGH SEAS.",
      "PARTS 2 AND 3 SYNOPSIS AND FORECAST",
      "SITUATION IS MODERATE OVER REMAINDER WATERS.",
      "NNNN",
    ].join("\n");
    // A second issuer on a second feed: its front sits on the route's
    // dateline crossing, so the merged console reads both bulletins
    const SECOND = [
      "FQPS43 NZKL 021200Z AUG 26",
      "MARINE WEATHER BULLETIN FOR SUBTROPIC",
      "Area from 25S to 40S, western boundary 170E, eastern boundary 170W.",
      "",
      "Issued by Meteorological Service of New Zealand,",
      "Wellington issued at 021200UTC Valid until 031200UTC.",
      "",
      "Part 2 - Situation analysis at 021200UTC:",
      "Front F9 24S 180 27S 179E 30S 176E, moving east 20kt.",
      "NNNN",
    ].join("\n");

    const app = createMockApp();
    // Tonga → Opua: crosses the antimeridian
    const route = {
      name: "Tonga to Opua",
      feature: {
        geometry: {
          coordinates: [
            [-175.2, -21.1],
            [174.3, -35.3],
          ],
        },
      },
    };
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return route;
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({
      bulletin_urls: [
        "https://met.test/navarea.txt",
        "https://met.test/second.txt",
      ],
    });
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler({ query: { route: "r1" } }, res);
      return res;
    };

    // Offline: bulletin refresh refuses, briefing refresh refuses
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "offline" }] },
      ],
    });
    let res = await call("/api/bulletin/refresh");
    assert.equal(res.code, 503);

    // Online: the combined fetch serves Open-Meteo + the bulletin
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const openMeteoFetch = mockOpenMeteo();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("met.test")) {
        return {
          ok: true,
          text: async () =>
            String(url).includes("second.txt") ? SECOND : NAVAREA,
          json: async () => ({}),
        };
      }
      return openMeteoFetch(url, opts);
    };
    try {
      res = await call("/api/bulletin/refresh");
      assert.equal(res.code, null);
      assert.deepEqual(res.payload.fetched, [
        "https://met.test/navarea.txt",
        "https://met.test/second.txt",
      ]);

      // Briefing refresh attaches the filtered bulletin to the payload
      res = await call("/api/briefing/refresh");
      assert.equal(res.code, null);

      res = await call("/api/briefing");
      const bulletin = res.payload.payload.metareaBulletin;
      assert.ok(bulletin, "bulletin attached");
      assert.equal(bulletin.source, "api");
      assert.equal(bulletin.blocks.length > 0, true);
      const trough = bulletin.blocks.find((b) => b.text.includes("TROUGH"));
      assert.ok(trough, "trough block intersects the Tonga track");
      assert.equal(trough.geometryType, "polygon");
      // Provenance (work doc #31): the feed URL the text arrived
      // from rides every surviving block
      assert.equal(trough.sourceUrl, "https://met.test/navarea.txt");
      // The raw console reads the whole set: one text per kept
      // bulletin, both issuers' full texts joined — not just the
      // newest entry's
      console.log(
        "DBG9 blocks:",
        JSON.stringify(bulletin.blocks.map((b) => b.text.slice(0, 40))),
      );
      console.log(
        "DBG9 merged entry text head:",
        JSON.stringify(bulletin.bulletinText.slice(0, 80)),
      );
      assert.match(bulletin.bulletinText, /TROUGH T1/);
      assert.match(bulletin.bulletinText, /Front F9/);
      // The raw console reads the whole set: one text per kept
      // bulletin, not just the newest entry's
      assert.match(bulletin.bulletinText, /TROUGH/);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Standalone bulletin route serves the filtered view too
    res = await call("/api/bulletin");
    assert.ok(res.payload, "bulletin served");
    assert.ok(res.payload.blocks.some((b) => b.text.includes("TROUGH")));

    plugin.stop();
  });

  test("configured stations extend the defaults (stale snapshots never shadow an issuer)", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    // A config snapshot saved by the UI before NZKL joined the defaults:
    // the single NFFN station must not shadow the new issuer
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    const plugin = pluginFactory(app);
    plugin.start({
      bulletin_stations: [{ zone: 14, header: "fqps01", station: "NFFN" }],
    });
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const fetched = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("tgftp.nws.noaa.gov")) {
        fetched.push(u);
        return { ok: true, text: async () => `${u}\nNNNN` };
      }
      return mockOpenMeteo()(url);
    };
    try {
      // The oneshot window resolves the zone from the vessel position
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });
      await plugin.__settle();
      assert.ok(
        fetched.some((u) => u.includes("fqps01.nffn")),
        "the configured station fetched",
      );
      assert.ok(
        fetched.some((u) => u.includes("fqps43.nzkl")),
        `the default station fetched alongside the snapshot: ${fetched.join(", ")}`,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("bulletins: nothing in force serves the empty shape, not a missing cache", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    // Atlantic warning text: no coordinate anywhere near the Pacific
    // track, so nothing survives the filter — the honest answer is
    // "cached, nothing in force" (empty shape), not a missing cache
    // Atlantic waters text, no severe keyword, no coordinate anywhere
    // near the Pacific track: nothing survives the filter — the honest
    // answer is "cached, nothing in force" (empty shape), not a
    // missing cache. A GALE/STORM line would be conservatively kept
    // for any track; this text is the honest quiet bulletin.
    const NAVAREA = [
      "FQNT01 KNHC 011200Z AUG 26",
      "HIGH SEAS FORECAST",
      "NWS OCEAN PREDICTION CENTER MIAMI FL",
      "SYNOPSIS FORECAST VALID UNTIL 021200Z AUG 26.",
      "EXPECT WINDS 25 KT IN THE OUTLOOK AREA EAST OF THE BASIN.",
      "NNNN",
    ].join("\n");

    const app = createMockApp();
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return {
            name: "Tonga to Opua",
            feature: {
              geometry: {
                coordinates: [
                  [-175.2, -21.1],
                  [174.3, -35.3],
                ],
              },
            },
          };
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    plugin.start({
      // The zone ladder's station is the Fiji bulletin — the NHC text
      // rides the custom feed configured for the same zone's waters
      bulletin_stations: [{ zone: 14, header: "fqps01", station: "NFFN" }],
      bulletin_urls: ["https://met.test/navarea.txt"],
    });
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, query = {}) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler({ query }, res);
      return res;
    };
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("met.test")) {
        return { ok: true, text: async () => NAVAREA };
      }
      if (String(url).includes("tgftp.nws.noaa.gov")) {
        return { ok: true, text: async () => NAVAREA };
      }
      return mockOpenMeteo()(url);
    };
    try {
      let res = await call("/api/bulletin/refresh");
      assert.equal(res.code, null);
      await plugin.__settle();

      // Route serve: the Tonga→Opua track is nowhere near the
      // Atlantic text — the empty shape rides, with the cached text
      // as the reading console
      res = await call("/api/briefing", { query: { route: "r1" } });
      const bulletin = res.payload.payload.metareaBulletin;
      assert.ok(bulletin, "empty shape attached, not a missing cache");
      assert.equal(bulletin.empty, true);
      assert.deepEqual(bulletin.blocks, []);
      assert.match(bulletin.issuedAt, /^2026/);
      assert.match(bulletin.bulletinText, /HIGH SEAS FORECAST/);

      // Standalone bulletin route: same merged view — and the raw
      // reading console keeps the cached text (the crew's offshore
      // reading material, applicability aside)
      res = await call("/api/bulletin");
      assert.equal(res.payload.empty, true);
      assert.deepEqual(res.payload.blocks, []);
      assert.match(res.payload.issuedAt, /^2026/);
      assert.match(res.payload.bulletinText, /HIGH SEAS FORECAST/);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("zone sources: TGFTP fast path and UKHO structured warnings merge", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const TGFTP_TEXT = [
      "FQPS01 NFFN 011200Z AUG 26",
      "ZCZC GA14",
      "NAVAREA XIV 114/26",
      "GALE WARNING.",
      "DEVELOPING TROUGH T1 WITH GALES WITHIN 120NM",
      "OF AXIS 21S 178W TO 24S 175W.",
      "NNNN",
    ].join("\n");

    const app = createMockApp();
    const route = {
      name: "Tonga to Opua",
      feature: {
        geometry: {
          coordinates: [
            [-175.2, -21.1],
            [174.3, -35.3],
          ],
        },
      },
    };
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return route;
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({
      bulletin_stations: [{ zone: 14, header: "fqps01", station: "NFFN" }],
    });
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler({ query: { route: "r1" } }, res);
      return res;
    };

    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const openMeteoFetch = mockOpenMeteo();
    const ukhoRequests = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("tgftp.nws.noaa.gov")) {
        return { ok: true, text: async () => TGFTP_TEXT };
      }
      if (u.includes("msi.admiralty.co.uk")) {
        ukhoRequests.push(u);
        return { ok: true, text: async () => UKHO_JSON };
      }
      if (u.includes("weather.gmdss.org")) {
        throw new Error("portal down");
      }
      return openMeteoFetch(url);
    };
    try {
      const res = await call("/api/briefing/refresh");
      assert.equal(res.code, null);

      // The UKHO coordinates NAVAREA I only: a zone XIV route never
      // fetches it (the old per-area JSON endpoint is gone)
      assert.deepEqual(ukhoRequests, []);
      const briefing = await call("/api/briefing");
      const bulletin = briefing.payload.payload.metareaBulletin;
      assert.ok(bulletin, "bulletin attached");
      const texts = bulletin.blocks.map((b) => b.text);
      assert.ok(
        bulletin.blocks.some((b) => b.text.includes("TROUGH")),
        "tgftp text block kept",
      );
      assert.match(bulletin.header, /GA14/); // TGFTP WMO header line
      assert.ok(bulletin.issuedAt);

      // Standalone bulletin route serves the same merged view
      const direct = await call("/api/bulletin");
      assert.ok(
        direct.payload.blocks.some((b) => b.text.includes("TROUGH")),
        "tgftp blocks on the standalone route",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("UKHO rung: NAVAREA I route scrapes the RNW page into the console", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const RNW_HTML = require("node:fs").readFileSync(
      join(__dirname, "fixtures", "ukho-rnw-sample.html"),
      "utf8",
    );
    const app = createMockApp();
    // A route across the North Sea: inside NAVAREA I, the zone the
    // UKHO actually coordinates
    const route = {
      name: "Channel hop",
      feature: {
        geometry: {
          coordinates: [
            [-5.0, 50.0],
            [1.0, 50.8],
          ],
        },
      },
    };
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return route;
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler({ query: { route: "r1" } }, res);
      return res;
    };
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const openMeteoFetch = mockOpenMeteo();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("msi.admiralty.co.uk")) {
        return { ok: true, text: async () => RNW_HTML };
      }
      if (u.includes("weather.gmdss.org")) {
        throw new Error("portal down");
      }
      return openMeteoFetch(url);
    };
    try {
      const res = await call("/api/briefing/refresh");
      assert.equal(res.code, null);
      const briefing = await call("/api/briefing");
      const bulletin = briefing.payload.payload.metareaBulletin;
      assert.ok(bulletin, "bulletin attached");
      const texts = bulletin.blocks.map((b) => b.text);
      // The scraped warnings ride the same ukho-json merge path:
      // reference + DTG header, full ANMB text, ukho provenance
      assert.ok(
        texts.some((t) => t.startsWith("NAVAREA I 220/26")),
        "scraped NAVAREA I warning kept",
      );
      assert.ok(
        bulletin.blocks.some((b) => b.source === "ukho"),
        "ukho blocks carry their source",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("synoptic chart: fetched on the online gate, served for the position zone", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const UTIF = require("../public/vendor/utif/UTIF.js");
    const rgba = new Uint8Array(8 * 4 * 4);
    for (let i = 0; i < 8 * 4; i++) {
      const v = i % 3 === 0 ? 0 : 255;
      rgba[i * 4] = v;
      rgba[i * 4 + 1] = v;
      rgba[i * 4 + 2] = v;
      rgba[i * 4 + 3] = 255;
    }
    const tif = Buffer.from(UTIF.encodeImage(rgba, 8, 4));

    const app = createMockApp();
    // Vessel in zone I waters (English Channel)
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: 50.0, longitude: -5.0 }
        : null;
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path) => {
      const [base, qs] = path.split("?");
      const r = app.getRoutes().find((x) => x.path === base);
      const res = {
        code: null,
        payload: null,
        body: null,
        type: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
        type(t) {
          this.type = t;
          return this;
        },
        send(b) {
          this.body = b;
          return this;
        },
      };
      await r.handler(
        { query: Object.fromEntries(new URLSearchParams(qs ?? "")) },
        res,
      );
      return res;
    };

    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const openMeteoFetch = mockOpenMeteo();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("/fax/")) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => tif,
        };
      }
      return openMeteoFetch(url);
    };
    try {
      // The online transition runs the here refresh, which pulls the
      // zone XIV chart alongside the weather. Poll for the compiled
      // briefing instead of a fixed sleep: the compile's duration
      // varies with the mocked fetch chain, and slow runners raced
      // the old fixed wait into a flake
      const deadline = Date.now() + 5000;
      for (;;) {
        const probe = await call("/api/brief-meta");
        if (probe.payload?.comfort) {
          break;
        }
        if (Date.now() > deadline) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const res = await call("/api/synoptic");
      assert.equal(res.type, "image/png");
      assert.equal(res.body[0], 0x89);
      assert.ok(res.body.length > 8);

      // Brief meta serves the same view the tile publishes
      const meta = await call("/api/brief-meta");
      assert.equal(meta.payload.comfort, "sporty");
      assert.equal(meta.payload.stale, false);
      assert.equal(meta.payload.ageHours, 0);

      // Explicit zone override and the no-chart case
      const z1 = await call("/api/synoptic?zone=1");
      assert.equal(z1.body[0], 0x89);
      const missing = await call("/api/synoptic?zone=15");
      assert.equal(missing.code, 404);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("notes: here refresh publishes placeable blocks to resources", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const TGFTP_TEXT = [
      "FQPS01 NFFN 271800",
      "ZCZC GA14",
      "NAVAREA XIV 114/26",
      "IN THE AREA SOUTH OF 10S AND WEST OF 165W, EXPECT SOUTHEAST WINDS 20",
      "TO 30 KNOTS. ROUGH TO VERY ROUGH SEAS.",
      "NNNN",
    ].join("\n");

    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -18.658, longitude: -173.982 }
        : null;
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler({ query: {} }, res);
      return res;
    };

    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const openMeteoFetch = mockOpenMeteo();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("tgftp.nws.noaa.gov")) {
        return { ok: true, text: async () => TGFTP_TEXT };
      }
      return openMeteoFetch(url);
    };
    try {
      const res = await call("/api/briefing/refresh");
      assert.equal(res.code, null);

      // The plugin serves its notes through the registered provider
      const provider = app
        .getResourceProviders()
        .find((p) => p.type === "notes");
      assert.ok(provider, "notes provider registered");
      const listed = await provider.methods.listResources({});
      const metareaIds = Object.keys(listed).filter((id) =>
        id.startsWith("metarea-"),
      );
      assert.equal(metareaIds.length, 1, "one metarea note written");
      const note = listed[metareaIds[0]];
      assert.match(note.description, /SOUTHEAST WINDS/);
      // Position is the center of the quadrant nearest the vessel
      assert.equal(note.position.latitude, -30);
      assert.equal(note.position.longitude, -176.25);
      assert.equal(note.properties.zone, 14);
      assert.equal(note.properties.sourcePlugin, "signalk-passage-briefing");
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("publication track: a here page load keeps the route's warning regions", async () => {
    // The regression behind "regions is empty": each trigger published
    // AND pruned against its own filter — a here-mode page load
    // (position-only track) wiped the route's warnings. The resources
    // are one canonical set: the union of the vessel position and the
    // active route (work doc #48).
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const TGFTP_TEXT = [
      "FQPS01 NFFN 271800",
      "ZCZC GA14",
      "NAVAREA XIV 114/26",
      // Contains the vessel at anchor (21.1S 175.2W)
      "GALE WARNING.",
      "IN THE AREA SOUTH OF 20S AND WEST OF 170W, EXPECT SOUTHEAST WINDS 20",
      "TO 25 KNOTS. ROUGH SEAS.",
      "",
      "PARTS 2 AND 3 : SYNOPSIS AND FORECAST VALID UNTIL OCT 181800 UTC.",
      "",
      // Intersects only the route's far end (35.3S in 174E)
      "TROUGH T1 30S 172E 33S 173E 35S 174E. T SLOW MOVING. POOR VISIBILITY",
      "IN SQUALLY THUNDERSTORMS WITHIN 150 NAUTICAL MILES OF T1.",
      "NNNN",
    ].join("\n");

    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : path === "navigation.course.activeRoute"
          ? { value: { href: "/resources/routes/r1" } }
          : null;
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return {
            name: "Tonga to Opua",
            feature: {
              geometry: {
                coordinates: [
                  [-175.2, -21.1],
                  [174.3, -35.3],
                ],
              },
            },
          };
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, query = {}) => {
      const r = app.getRoutes().find((x) => x.path === path);
      const res = {
        code: null,
        payload: null,
        status(c) {
          this.code = c;
          return this;
        },
        json(p) {
          this.payload = p;
        },
      };
      await r.handler({ query }, res);
      return res;
    };

    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });
    const openMeteoFetch = mockOpenMeteo();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("tgftp.nws.noaa.gov")) {
        return { ok: true, text: async () => TGFTP_TEXT };
      }
      return openMeteoFetch(url);
    };
    try {
      // The refresh compiles the route (activeRoute wins) and the
      // publication pass covers position + route: BOTH blocks' regions
      const refresh = await call("/api/briefing/refresh", { route: "r1" });
      assert.equal(refresh.code, null);
      const regionsProvider = app
        .getResourceProviders()
        .find((p) => p.type === "regions");
      const listed = await regionsProvider.methods.listResources({});
      const areaIds = Object.keys(listed).filter((id) =>
        id.startsWith("metarea-area-"),
      );
      assert.equal(
        areaIds.length,
        2,
        "route and vessel warnings both published",
      );

      // A here-mode page load re-filters the console to the position
      // alone — and must NOT prune the route's warning regions
      const here = await call("/api/briefing", { route: "" });
      assert.equal(here.payload.mode, "here");
      const afterServe = await regionsProvider.methods.listResources({});
      const afterAreaIds = Object.keys(afterServe).filter((id) =>
        id.startsWith("metarea-area-"),
      );
      assert.equal(
        afterAreaIds.length,
        2,
        "here page load must not wipe the route's regions",
      );

      // A RESTARTED plugin (fresh process, no compile ever ran) must
      // still publish the served briefing's track: the cached route
      // payload's waypoints are the publication track hint on serve
      const fetchRestore = originalFetch;
      globalThis.fetch = async (url) => openMeteoFetch(url);
      try {
        plugin.stop();
        const second = pluginFactory(app);
        second.start({});
        second.registerWithRouter(app.router);
        const served = await call("/api/briefing", { route: "r1" });
        assert.equal(served.payload.mode, "route");
        // The restarted plugin registered its own provider instance —
        // the latest one serves the store
        const restartRegions = app
          .getResourceProviders()
          .filter((p) => p.type === "regions")
          .at(-1);
        const afterRestart = await restartRegions.methods.listResources({});
        const restartAreaIds = Object.keys(afterRestart).filter((id) =>
          id.startsWith("metarea-area-"),
        );
        assert.equal(
          restartAreaIds.length,
          2,
          "a restarted plugin's cached page load republishes the route's regions",
        );
        second.stop();
      } finally {
        globalThis.fetch = fetchRestore;
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("space events: attached to here briefings, degraded when endpoints fail", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    // Forecast rows inside the 24h forward window relative to now
    const iso = (offsetHours) =>
      new Date(Date.now() + offsetHours * 3600000)
        .toISOString()
        .replace(/\.\d{3}Z$/, "");
    const KP = JSON.stringify([
      { time_tag: iso(-3), kp: 2, observed: "observed" },
      { time_tag: iso(3), kp: 9, observed: "predicted" },
    ]);
    // A naked-eye comet: deterministic (no night gate), so the wiring
    // assertion below holds at any wall-clock time; the aurora path
    // (Kp x magnetic latitude x night) is covered by the unit tests
    const SBDB = JSON.stringify({
      fields: ["full_name", "M1", "K1", "r", "dist"],
      rows: [["C/2026 A1 (Plugin Test)", 4.0, 10, 1.2, 0.5]],
    });
    const app = createMockApp();
    app.getSelfPath = (path) => {
      if (path === "navigation.position") {
        return { latitude: -50, longitude: 170 };
      }
      return null;
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    const call = async (path, req = { query: {} }) => {
      const route = app.getRoutes().find((r) => r.path === path);
      const res = {
        code: null,
        payload: null,
        status(code) {
          this.code = code;
          return this;
        },
        json(payload) {
          this.payload = payload;
        },
      };
      await route.handler(req, res);
      return res;
    };
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("swpc.noaa.gov")) {
        return {
          ok: true,
          status: 200,
          json: async () => JSON.parse(KP),
        };
      }
      if (u.includes("ssd-api.jpl.nasa.gov")) {
        return {
          ok: true,
          status: 200,
          json: async () => JSON.parse(SBDB),
        };
      }
      return mockOpenMeteo()(url, opts);
    };
    try {
      // Space events attach to the here payload. The comet is
      // wall-clock independent; the aurora depends on local night at
      // the vessel and may or may not fire (unit-tested separately)
      await call("/api/briefing/refresh");
      const res = await call("/api/briefing");
      assert.equal(res.code, null);
      const events = res.payload.payload.spaceEvents ?? [];
      const comet = events.find((e) => e.kind === "comet");
      assert.ok(comet, "comet event attached");
      assert.match(comet.description, /C\/2026 A1/);
      for (const e of events.filter((x) => x.kind === "aurora")) {
        assert.equal(e.tactical, true);
        assert.match(e.description, /Look south/);
      }

      // Endpoints down: refresh still succeeds, events degrade to none
      globalThis.fetch = async (url, opts) => {
        if (
          String(url).includes("swpc.noaa.gov") ||
          String(url).includes("ssd-api.jpl.nasa.gov")
        ) {
          throw new Error("network down");
        }
        return mockOpenMeteo()(url, opts);
      };
      const res2 = await call("/api/briefing/refresh");
      assert.equal(res2.code, null);
      const res3 = await call("/api/briefing");
      // Fetched sources degrade to none; local ephemeris events are
      // wall-clock dependent, so assert on the fetched kinds only
      const degraded = res3.payload.payload.spaceEvents ?? [];
      assert.ok(degraded.every((e) => !["aurora", "comet"].includes(e.kind)));
      // Nightly moon/twilight context rides the payload regardless
      const nights = res3.payload.payload.celestialNights ?? [];
      assert.ok(nights.length > 0);
      assert.ok(
        nights.every((n) => n.moonIllumination >= 0 && n.moonIllumination <= 1),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("plotter tile: publishes brief meta, acknowledge clears hasNew", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return {
            name: "Sabado Crossing",
            feature: {
              geometry: {
                coordinates: [
                  [0, 0],
                  [0, 1.5],
                ],
              },
            },
          };
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});
    plugin.registerWithRouter(app.router);
    const feed = app.getDeltaHandlers()[0];
    feed({
      updates: [
        { values: [{ path: "network.internet.state", value: "online" }] },
      ],
    });

    // Providers + asset mount registered: the plotter-extension
    // manifest, the Status Tiles example set, the notes store and the
    // regions store (work doc #48)
    const providers = app.getResourceProviders();
    assert.equal(providers.length, 4);
    assert.deepEqual(providers.map((p) => p.type).sort(), [
      "notes",
      "plotterExtensions",
      "regions",
      "statusTileExamples",
    ]);
    assert.equal(
      app.getMounts()[0].prefix,
      "/plotterext/signalk-passage-briefing",
    );

    const values = (delta) =>
      Object.fromEntries(delta.updates[0].values.map((v) => [v.path, v.value]));
    const briefValues = () =>
      app
        .getPublishedDeltas()
        // The staleness-contract meta delta (issue #5) carries no
        // values: keep the filter to the value publications
        .filter((d) =>
          d.updates[0].values?.some((v) =>
            v.path.startsWith("navigation.briefing."),
          ),
        )
        .map(values);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      const call = async (path, req = { query: {} }) => {
        const r = app.getRoutes().find((x) => x.path === path);
        const res = {
          code: null,
          payload: null,
          status(c) {
            this.code = c;
            return this;
          },
          json(p) {
            this.payload = p;
          },
        };
        await r.handler(req, res);
        return res;
      };
      await call("/api/briefing/refresh", { query: { route: "r1" } });

      const meta = briefValues().at(-1);
      assert.equal(meta["navigation.briefing.route"], "Sabado Crossing");
      assert.equal(meta["navigation.briefing.hasNew"], true);
      assert.ok(meta["navigation.briefing.generatedAt"]);

      // Acknowledge put clears the NEW badge
      const ack = app.getPutHandlers()["navigation.briefing.acknowledgedAt"];
      assert.ok(ack, "ack put handler registered");
      await ack.handler(
        "vessels.self",
        "navigation.briefing.acknowledgedAt",
        meta["navigation.briefing.generatedAt"],
      );
      const after = briefValues().at(-1);
      assert.equal(after["navigation.briefing.hasNew"], false);
      assert.ok(
        existsSync(join(app.dataDir, "weather", "ack.json")),
        "ack persisted",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Stop empties the provider so hosts tear the context down
    plugin.stop();
    assert.deepEqual(await providers[0].methods.listResources(), {});
  });

  /**
   * Waits until a predicate holds, polling with a deadline — the
   * fire-and-forget refresh chains (`runFetch` is not awaited by the
   * delta feed) need wall-clock-independent waiting on slow CI.
   *
   * @param {() => boolean} predicate
   * @param {number} [timeoutMs=5000]
   * @returns {Promise<void>} Rejects when the deadline passes
   */
  async function waitFor(predicate, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error("waitFor: predicate never held");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Waits until a file exists (parent directories auto-created by the
   * plugin's cache writes) with a deadline.
   *
   * @param {string} filePath
   * @param {number} [timeoutMs=5000]
   * @returns {Promise<void>}
   */
  async function waitForFile(filePath, timeoutMs = 5000) {
    await waitFor(() => existsSync(filePath), timeoutMs);
  }

  test("oneshot fetch prefers the active route over the last briefed one", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    const geometry = (lat) => ({
      feature: {
        geometry: {
          coordinates: [
            [0, 0],
            [0, lat],
          ],
        },
      },
    });
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return { name: "Old", ...geometry(1.5) };
        }
        if (resType === "routes" && resId === "r2") {
          return { name: "Active", ...geometry(1.2) };
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});

    // Previous session briefed r1
    mkdirSync(join(app.dataDir, "weather"), { recursive: true });
    writeFileSync(join(app.dataDir, "weather", "last-route"), "r1");

    // Now sailing r2 while the link comes up
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      app.getDeltaHandlers()[0]({
        updates: [
          {
            values: [
              { path: "network.internet.state", value: "online" },
              {
                path: "navigation.course.activeRoute",
                value: { href: "/resources/routes/r2" },
              },
            ],
          },
        ],
      });
      // The oneshot fetch is fire-and-forget and reaches its fetch
      // calls on microtasks AFTER feedDelta returns: the mock must
      // stay active until the briefing lands, or the chain hits the
      // real Open-Meteo API (CI flake, work doc #28 session). Wait on
      // the actual refresh chain, not the clock.
      await waitForFile(join(app.dataDir, "weather", "latest-r2.json"));
      await plugin.__settle();
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.ok(
      existsSync(join(app.dataDir, "weather", "latest-r2.json")),
      "active route r2 briefed",
    );
    assert.ok(
      !existsSync(join(app.dataDir, "weather", "latest-r1.json")),
      "stale r1 not re-briefed",
    );
    assert.ok(existsSync(join(app.dataDir, "weather", "last-route")));
    assert.equal(
      readFileSync(join(app.dataDir, "weather", "last-route"), "utf8"),
      "r2",
    );

    plugin.stop();
  });

  test("position arrival retries a oneshot that failed without a fix (issue #3)", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    // Power-on race: the internet link is up before the GPS receivers
    // have a fix, so the server has no vessel position yet.
    let fixed = false;
    app.getSelfPath = (path) =>
      path === "navigation.position" && fixed
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    const plugin = pluginFactory(app);
    plugin.start({});
    const feed = app.getDeltaHandlers()[0];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      // Internet comes up: the oneshot fires into the position-less
      // server and fails.
      feed({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });
      await waitFor(() =>
        app
          .getErrors()
          .some((m) =>
            /Here refresh failed \(oneshot\): No vessel position available/.test(
              String(m),
            ),
          ),
      );
      assert.ok(
        app
          .getErrors()
          .some((m) =>
            /Here refresh failed \(oneshot\): No vessel position available/.test(
              String(m),
            ),
          ),
      );

      // The fix arrives: the position delta re-runs the fetch.
      fixed = true;
      feed({
        updates: [
          {
            values: [
              {
                path: "navigation.position",
                value: { latitude: -21.1, longitude: -175.2 },
              },
            ],
          },
        ],
      });
      await waitFor(() => /\(position\)/.test(app.getStatus()));
      assert.match(
        app.getStatus(),
        /Conditions here cached at .* \(position\)/,
      );
      assert.ok(
        existsSync(join(app.dataDir, "weather", "here.json")),
        "here payload cached by the retry",
      );

      // One retry per failure: further position deltas re-fetch
      // nothing (the flag is consumed by the first retry).
      const afterRetry = app.getStatus();
      feed({
        updates: [
          {
            values: [
              {
                path: "navigation.position",
                value: { latitude: -21.1, longitude: -175.2 },
              },
            ],
          },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(app.getStatus(), afterRetry);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("oneshot fetch falls back to conditions here when the briefed route is gone", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -21.1, longitude: -175.2 }
        : null;
    // The server no longer knows the last briefed route
    app.resourcesApi = {
      async getResource(resType, resId) {
        throw new Error(`Resource not found! (${resId})`);
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});

    // Previous session briefed a route that has since been deleted
    mkdirSync(join(app.dataDir, "weather"), { recursive: true });
    writeFileSync(
      join(app.dataDir, "weather", "last-route"),
      "31f1ea06-5efa-4e00-b9c8-8d08e16a40f9",
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      app.getDeltaHandlers()[0]({
        updates: [
          {
            values: [{ path: "network.internet.state", value: "online" }],
          },
        ],
      });
      await waitFor(() => /Conditions here cached at/.test(app.getStatus()));
      assert.match(app.getStatus(), /Conditions here cached at/);
      assert.ok(
        existsSync(join(app.dataDir, "weather", "here.json")),
        "conditions here refreshed instead",
      );
      assert.ok(
        !existsSync(join(app.dataDir, "weather", "last-route")),
        "stale last-route pointer removed",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("staleness backstop re-fetches an aged briefing while online", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: 0, longitude: 0 }
        : path === "navigation.course.activeRoute"
          ? { value: { href: "/resources/routes/r1" } }
          : null;
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return {
            name: "Passage",
            feature: {
              geometry: {
                coordinates: [
                  [0, 0],
                  [0, 1.5],
                ],
              },
            },
          };
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      // Internet comes up: the oneshot briefs the active route
      app.getDeltaHandlers()[0]({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });
      await waitFor(() => /cached at/.test(app.getStatus()));

      // Age the cache beyond the route TTL
      const file = join(app.dataDir, "weather", "latest-r1.json");
      const aged = JSON.parse(readFileSync(file, "utf8"));
      aged.metadata.fetchedAt = new Date(
        Date.now() - 27 * 60 * 60 * 1000,
      ).toISOString();
      writeFileSync(file, JSON.stringify(aged));

      await plugin.refreshIfStale();
      assert.match(app.getStatus(), /\(stale\)/);
      const refreshed = JSON.parse(readFileSync(file, "utf8"));
      assert.ok(
        refreshed.metadata.fetchedAt > aged.metadata.fetchedAt,
        "payload re-fetched",
      );

      // Rate limit: an immediate second check does nothing
      const afterFirst = app.getStatus();
      await plugin.refreshIfStale();
      assert.equal(app.getStatus(), afterFirst);
    } finally {
      globalThis.fetch = originalFetch;
    }

    plugin.stop();
  });

  test("staleness backstop respects fresh caches and offline links", async () => {
    const { mockOpenMeteo } = require("./openmeteo-mock.js");
    const app = createMockApp();
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: 0, longitude: 0 }
        : path === "navigation.course.activeRoute"
          ? { value: { href: "/resources/routes/r1" } }
          : null;
    app.resourcesApi = {
      async getResource(resType, resId) {
        if (resType === "routes" && resId === "r1") {
          return {
            name: "Passage",
            feature: {
              geometry: {
                coordinates: [
                  [0, 0],
                  [0, 1.5],
                ],
              },
            },
          };
        }
        throw new Error("not found");
      },
    };
    const plugin = pluginFactory(app);
    plugin.start({});

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockOpenMeteo();
    try {
      // Internet comes up, the oneshot briefs the route: the cache is
      // fresh, so the backstop must not touch it
      app.getDeltaHandlers()[0]({
        updates: [
          { values: [{ path: "network.internet.state", value: "online" }] },
        ],
      });
      await waitFor(() => /cached at/.test(app.getStatus()));
      const freshStatus = app.getStatus();
      await plugin.refreshIfStale();
      assert.equal(app.getStatus(), freshStatus);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Offline: a stale cache alone must not trigger anything
    app.getDeltaHandlers()[0]({
      updates: [
        { values: [{ path: "network.internet.state", value: "offline" }] },
      ],
    });
    const file = join(app.dataDir, "weather", "latest-r1.json");
    const aged = JSON.parse(readFileSync(file, "utf8"));
    aged.metadata.fetchedAt = new Date(
      Date.now() - 48 * 60 * 60 * 1000,
    ).toISOString();
    writeFileSync(file, JSON.stringify(aged));
    const offlineStatus = app.getStatus();
    await plugin.refreshIfStale();
    assert.equal(app.getStatus(), offlineStatus);

    plugin.stop();
  });
});

test("hazard events: GDACS feed rides the online window into the payload and notes", async () => {
  const { mockOpenMeteo } = require("./openmeteo-mock.js");
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  // Real feed shape (fixture trimmed from the live GDACS RSS) plus a
  // synthetic Orange earthquake near the test vessel
  const gdacsXml = readFileSync(
    join(__dirname, "fixtures", "gdacs-rss-sample.xml"),
    "utf8",
  ).replace(
    "</rss>",
    `<item>
      <title>Orange earthquake alert near the vessel</title>
      <description>M6.2 earthquake, 90 km deep, near the route.</description>
      <link>https://www.gdacs.org/report.aspx?eventtype=EQ&amp;eventid=1</link>
      <pubDate>${new Date(Date.now() - 3600000).toUTCString()}</pubDate>
      <gdacs:eventtype>EQ</gdacs:eventtype>
      <gdacs:alertlevel>Orange</gdacs:alertlevel>
      <guid isPermaLink="false">EQTEST1</guid>
      <georss:point>-18.5 178.0</georss:point>
    </item>
  </rss>`,
  );

  const app = createMockApp();
  // The weather-map sibling webapp is installed: its viewer link
  // becomes the weather provenance's on-board flavor (work doc #31)
  app.webapps = [{ name: "signalk-weather-map" }];
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { latitude: -18.658, longitude: -173.982 }
      : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  const feed = app.getDeltaHandlers()[0];
  const call = async (path) => {
    const r = app.getRoutes().find((x) => x.path === path);
    const res = {
      code: null,
      payload: null,
      status(c) {
        this.code = c;
        return this;
      },
      json(p) {
        this.payload = p;
      },
    };
    await r.handler({ query: {} }, res);
    return res;
  };

  feed({
    updates: [
      { values: [{ path: "network.internet.state", value: "online" }] },
    ],
  });
  const openMeteoFetch = mockOpenMeteo();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("gdacs.org")) {
      return { ok: true, text: async () => gdacsXml };
    }
    return openMeteoFetch(url);
  };
  try {
    await call("/api/briefing/refresh");
    const res = await call("/api/briefing");
    const events = res.payload.payload.hazardEvents ?? [];
    const near = events.find((e) => e.id === "EQTEST1");
    assert.ok(near, "near-vessel event survives the geography filter");
    assert.equal(near.alertLevel, "orange");
    assert.ok(near.distanceNm < 500, `distance ${near.distanceNm}`);
    assert.equal(typeof near.bearingDeg, "number");
    // Provenance (work doc #31): the GDACS event page rides the event
    assert.match(near.provenance.url, /gdacs\.org/);
    assert.equal(near.provenance.kind, "warning");
    assert.equal(near.provenance.label, "GDACS");
    // Weather provenance (work doc #31): the Open-Meteo origin rides
    // the payload, and the installed weather-map sibling becomes the
    // on-board viewer base
    assert.match(
      res.payload.payload.metadata.provenance.url,
      /open-meteo\.com\/en\/docs/,
    );
    assert.equal(
      res.payload.payload.metadata.provenance.viewerBase,
      "/signalk-weather-map/",
    );

    // The surviving event publishes as a chart note
    const provider = app.getResourceProviders().find((p) => p.type === "notes");
    const listed = await provider.methods.listResources({});
    const hazardIds = Object.keys(listed).filter((id) =>
      id.startsWith("hazard-"),
    );
    assert.equal(hazardIds.length, 1, "one hazard note written");
    assert.equal(listed[hazardIds[0]].properties.category, "hazard-event");
    assert.equal(listed[hazardIds[0]].position.latitude, -18.5);
  } finally {
    globalThis.fetch = originalFetch;
  }

  plugin.stop();
});

test("zone transitions: briefing survives when zone tiles cannot download", async () => {
  const { mockOpenMeteo } = require("./openmeteo-mock.js");
  const app = createMockApp();
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { latitude: -18.658, longitude: -173.982 }
      : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  const feed = app.getDeltaHandlers()[0];
  const call = async (path) => {
    const r = app.getRoutes().find((x) => x.path === path);
    const res = {
      code: null,
      payload: null,
      status(c) {
        this.code = c;
        return this;
      },
      json(p) {
        this.payload = p;
      },
    };
    await r.handler({ query: {} }, res);
    return res;
  };

  feed({
    updates: [
      { values: [{ path: "network.internet.state", value: "online" }] },
    ],
  });
  const openMeteoFetch = mockOpenMeteo();
  const originalFetch = globalThis.fetch;
  // The maritime-zones package fetches its tiles over the global
  // fetch too: the Open-Meteo mock answers the GitHub release URLs
  // with weather JSON, so tile downloads fail their shape check and
  // the zone features must degrade to absent, never fail the refresh
  globalThis.fetch = openMeteoFetch;
  try {
    await call("/api/briefing/refresh");
    const res = await call("/api/briefing");
    assert.equal(res.code, null);
    assert.ok(res.payload.payload.waypoints.length > 0);
    // No tile data: no transitions field, no disclaimer
    assert.equal(res.payload.payload.zoneTransitions, undefined);
    assert.equal(res.payload.payload.zoneDisclaimer, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }

  plugin.stop();
});

test("energy forecast: predictor delta adapts into the payload", async () => {
  const { mockOpenMeteo } = require("./openmeteo-mock.js");
  const app = createMockApp();
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { latitude: -18.658, longitude: -173.982 }
      : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  const feed = app.getDeltaHandlers()[0];
  const call = async (path) => {
    const r = app.getRoutes().find((x) => x.path === path);
    const res = {
      code: null,
      payload: null,
      status(c) {
        this.code = c;
        return this;
      },
      json(p) {
        this.payload = p;
      },
    };
    await r.handler({ query: {} }, res);
    return res;
  };

  feed({
    updates: [
      { values: [{ path: "network.internet.state", value: "online" }] },
    ],
  });
  // The predictor's hourly forecast arrives as one delta value
  feed({
    updates: [
      {
        values: [
          {
            path: "electrical.energy.prediction.forecast.hourly",
            value: [
              {
                hour: 0,
                time: new Date(Date.now() + 3600000).toISOString(),
                idealSolarYieldWh: 100,
                idealWindYieldWh: 0,
                idealHydroYieldWh: 0,
                alternatorWh: 0,
                houseLoadWh: 80,
                idealNetWh: 20,
                idealSoC: 0.85,
              },
            ],
          },
          {
            path: "electrical.energy.prediction.status",
            value: "surplus",
          },
          {
            path: "electrical.energy.prediction.surplus",
            value: 1200,
          },
          {
            path: "electrical.energy.prediction.surplus.from",
            value: "2026-10-03T10:00:00.000Z",
          },
          {
            path: "electrical.energy.prediction.surplus.to",
            value: "2026-10-03T15:00:00.000Z",
          },
        ],
      },
    ],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockOpenMeteo();
  try {
    await call("/api/briefing/refresh");
    const res = await call("/api/briefing");
    const series = res.payload.payload.energyHourly ?? [];
    assert.equal(series.length, 1);
    assert.equal(series[0].solarWh, 100); // Total generation
    assert.equal(series[0].loadWh, 80);
    assert.equal(series[0].netWh, 20);
    assert.equal(series[0].soc, 0.85);
    // The predictor's own surplus term rides the payload as an event
    const events = res.payload.payload.energyEvents ?? [];
    const surplus = events.find((e) => e.type === "surplus");
    assert.ok(surplus, "surplus event derived from the predictor's state");
    assert.equal(surplus.netWh, 1200);
    assert.equal(surplus.timestamp, "2026-10-03T10:00:00.000Z");
    assert.equal(surplus.endTimestamp, "2026-10-03T15:00:00.000Z");
  } finally {
    globalThis.fetch = originalFetch;
  }

  plugin.stop();
});

test("source status: SK availability recorded and served at /sources", async () => {
  const app = createMockApp();
  app.getSelfPath = (path) =>
    path === "polars.activePolar" ? { value: "default" } : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);

  // The internet state arrives over the stream; navigation state and
  // house SoC never do (no battery provider on this mock)
  const feed = app.getDeltaHandlers()[0];
  feed({
    updates: [
      {
        values: [{ path: "network.internet.state", value: "online" }],
      },
    ],
  });

  const route = app.getRoutes().find((r) => r.path === "/sources");
  assert.ok(route, "GET /sources registered");
  const res = {
    payload: null,
    status() {
      return this;
    },
    json(payload) {
      this.payload = payload;
    },
  };

  // During the startup grace the delta-fed paths are not recorded at
  // all: the server has not replayed current values to the new
  // subscriptions yet, so a snapshot would lie about sources that are
  // about to populate (navigation.state arrives a few seconds in)
  plugin.__setStartedAt(new Date("2026-10-03T06:00:00Z").getTime());
  await plugin.recordSignalKSources(new Date("2026-10-03T06:00:00Z"));
  await route.handler({}, res);
  let entries = Object.fromEntries(
    res.payload.map((entry) => [entry.id, entry]),
  );
  assert.equal(
    entries["sk-internet-state"],
    undefined,
    "path sources skipped in grace",
  );
  assert.ok(
    entries["sk-routes-resources"],
    "non-path sources record during grace",
  );

  // Past the grace: required paths with data read OK; missing
  // required ones fail as unavailable; optional ones absent —
  // information, not error
  plugin.__setStartedAt(new Date("2026-10-03T03:00:00Z").getTime());
  await plugin.recordSignalKSources(new Date("2026-10-03T06:00:00Z"));
  await route.handler({}, res);
  entries = Object.fromEntries(res.payload.map((entry) => [entry.id, entry]));
  assert.equal(entries["sk-internet-state"].lastStatus, "ok");
  assert.equal(entries["sk-internet-state"].kind, "signalk");
  // Optional: unset navigation.state is a degrade-to-absent, not a
  // failure (the state machine and the departure anchor both handle
  // unset gracefully)
  assert.equal(entries["sk-navigation-state"].lastStatus, "absent");
  assert.equal(entries["sk-house-soc"].lastStatus, "fail");
  assert.equal(entries["sk-active-route"].lastStatus, "absent");
  assert.equal(entries["sk-energy-prediction"].lastStatus, "absent");
  assert.equal(entries["sk-polar"].lastStatus, "ok");
  assert.equal(entries["sk-ships-time"].lastStatus, "absent");
  assert.equal(entries["sk-routes-resources"].lastStatus, "fail");

  // Configured sources have entries even before their first cycle
  assert.equal(entries["weather-track"].lastStatus, null);
  assert.equal(entries["hazard-gdacs"].lastStatus, null);
  assert.equal(
    entries["bulletin-custom-0"].url,
    pluginFactory.DEFAULTS.bulletin_urls[0],
  );

  plugin.stop();
});

test("CAP alerts: the filter gates the payload — a cached wrong-ocean, minor, expired alert never rides (work doc #24/#31 regression)", async () => {
  const { mockOpenMeteo } = require("./openmeteo-mock.js");
  const { readFileSync } = require("node:fs");
  const { join: pathJoin } = require("node:path");
  const capSource = require("../plugin/cap-source.js");
  const app = createMockApp();
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { latitude: -18.658, longitude: -173.982 }
      : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);

  // The cache already holds the Puerto Rico tsunami information
  // statement (Minor severity, zero-radius circle at the Caribbean
  // epicentre, long expired) — a real incident: the provenance pass
  // once re-mapped the unfiltered cache over the gated payload, and
  // this alert reached a Tonga vessel's Official Alerts card
  const pr = capSource.parseCapAlert(
    readFileSync(
      pathJoin(__dirname, "fixtures", "cap", "phebcap-sample.xml"),
      "utf8",
    ),
    { sourceUrl: capSource.CAP_DEFAULT_URL },
  );
  await capSource.saveCapAlerts(app.getDataDirPath(), [pr]);

  // The feed now answers with a live Severe tsunami warning for the
  // vessel's own waters
  const iso = (offsetHours) =>
    `${new Date(Date.now() + offsetHours * 3600000).toISOString().replace("Z", "-00:00")}`;
  const tonga = `<?xml version="1.0" encoding="UTF-8"?><alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
    <identifier>PHEB-TEST-TONGA</identifier>
    <sender>ntwc@noaa.gov</sender>
    <sent>${iso(-1)}</sent>
    <msgType>Alert</msgType>
    <source>PTWC</source>
    <info>
      <event>Tsunami Warning</event>
      <severity>Severe</severity>
      <expires>${iso(6)}</expires>
      <senderName>NWS PACIFIC TSUNAMI WARNING CENTER HONOLULU HI</senderName>
      <headline>Tsunami Warning for Tongan waters</headline>
      <description>Test event for the filter regression.</description>
      <instruction>Move to high ground.</instruction>
      <web>http://www.tsunami.gov/events/PHEB/test/WECA42.txt</web>
      <area><areaDesc>Tongan waters</areaDesc><circle>-18.658,-173.982 200.0</circle></area>
    </info>
  </alert>`;

  const feed = app.getDeltaHandlers()[0];
  const call = async (path) => {
    const r = app.getRoutes().find((x) => x.path === path);
    const res = {
      code: null,
      payload: null,
      status(c) {
        this.code = c;
        return this;
      },
      json(p) {
        this.payload = p;
      },
    };
    await r.handler({ query: {} }, res);
    return res;
  };

  feed({
    updates: [
      { values: [{ path: "network.internet.state", value: "online" }] },
    ],
  });
  const openMeteoFetch = mockOpenMeteo();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("PHEBCAP")) {
      return { ok: true, text: async () => tonga };
    }
    return openMeteoFetch(url);
  };
  try {
    // No route briefed: the oneshot falls back to conditions here,
    // whose attachCapAlerts filters against the position alone
    await call("/api/briefing/refresh");
    const res = await call("/api/briefing");
    const alerts = res.payload.payload.capAlerts ?? [];
    assert.equal(
      alerts.length,
      1,
      `exactly the Tonga warning rides the payload, got: ${alerts.map((a) => a.identifier).join(", ")}`,
    );
    assert.equal(alerts[0].identifier, "PHEB-TEST-TONGA");
    // Provenance rides the survivor, and the placeholder instruction
    // is gone
    assert.match(alerts[0].provenance.url, /tsunami\.gov/);
    assert.equal(alerts[0].provenance.label, "Official alert page");
    assert.equal(alerts[0].instruction, "Move to high ground.");
  } finally {
    globalThis.fetch = originalFetch;
  }

  plugin.stop();
});

test("serve-time bulletin re-filter: cached payload blocks recompute", async () => {
  const { mockOpenMeteo } = require("./openmeteo-mock.js");
  const TGFTP_TEXT = [
    "FQPS01 NFFN 011200Z AUG 26",
    "ZCZC GA14",
    "NAVAREA XIV 114/26",
    "SOUTH PACIFIC FIJI WATERS",
    "GALE WARNING",
    "PART 1 WARNING",
    "DEVELOPING TROUGH T1 WITH SQUALLS AND GALES WITHIN 120NM",
    "EAST OF AXIS 16S 170E TO 20S 178W TO 25S 175W AT 011200Z.",
    "EXPECT WINDS 35 KNOTS. ROUGH SEAS WITH HEAVY SWELLS.",
    "PARTS 2 AND 3 SYNOPSIS AND FORECAST",
    "SITUATION IS MODERATE OVER REMAINDER WATERS.",
    "NNNN",
  ].join("\n");

  const app = createMockApp();
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { latitude: -21.1, longitude: -175.2 }
      : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  const feed = app.getDeltaHandlers()[0];
  const call = async (path, req = { query: {} }) => {
    const r = app.getRoutes().find((x) => x.path === path);
    const res = {
      code: null,
      payload: null,
      status(c) {
        this.code = c;
        return this;
      },
      json(p) {
        this.payload = p;
      },
    };
    await r.handler(req, res);
    return res;
  };
  feed({
    updates: [
      { values: [{ path: "network.internet.state", value: "online" }] },
    ],
  });
  const openMeteoFetch = mockOpenMeteo();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("tgftp.nws.noaa.gov")) {
      return { ok: true, text: async () => TGFTP_TEXT };
    }
    if (u.includes("weather.gmdss.org") || u.includes("msi.admiralty.co.uk")) {
      throw new Error("down");
    }
    return openMeteoFetch(url);
  };
  try {
    // Compile the here payload: its metareaBulletin is computed at
    // compile time, in this case with the current filter. The online
    // transition also fired a fire-and-forget oneshot here refresh —
    // settle it, or its late bulletin-cache write races the serve
    // path below
    await call("/api/briefing/refresh");
    await plugin.__settle();

    // Simulate a payload compiled by an older plugin version: stale
    // blocks that the current filter would never produce
    const hereFile = join(app.dataDir, "weather", "here.json");
    const payload = JSON.parse(readFileSync(hereFile, "utf8"));
    payload.metareaBulletin.blocks = ["STALE BOILERPLATE THE OLD FILTER KEPT"];
    writeFileSync(hereFile, JSON.stringify(payload));

    const res = await call("/api/briefing", { query: { route: "" } });
    const blocks = res.payload.payload.metareaBulletin.blocks.map(
      (b) => b.text,
    );
    assert.ok(
      !blocks.some((t) => t.includes("STALE BOILERPLATE")),
      "stale compile-time blocks replaced at serve time",
    );
    assert.ok(
      blocks.some((t) => t.includes("TROUGH")),
      "recomputed console carries the real warning",
    );
    assert.ok(
      !blocks.some((t) => t.includes("SITUATION")),
      "boilerplate rule applies at serve time too",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  plugin.stop();
});

test("route progress: briefing trims to the sailed legs (work doc #28)", async () => {
  const { mockOpenMeteo } = require("./openmeteo-mock.js");
  const app = createMockApp();
  // Vessel 30 nm into the 90 nm meridian route ([0,0] → [0,0.5] →
  // [0,1.5]), past the 0.5° waypoint, navigating toward the last point
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { latitude: 0.5, longitude: 0 }
      : path === "navigation.course.activeRoute"
        ? {
            href: "/resources/routes/r1",
            pointIndex: 2,
          }
        : null;
  app.resourcesApi = {
    async getResource(resType, resId) {
      if (resType === "routes" && resId === "r1") {
        return {
          name: "Meridian leg",
          feature: {
            geometry: {
              coordinates: [
                [0, 0],
                [0, 0.5],
                [0, 1.5],
              ],
            },
          },
        };
      }
      throw new Error("not found");
    },
  };
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  const feed = app.getDeltaHandlers()[0];
  const call = async (path, options = {}) => {
    const r = app.getRoutes().find((x) => x.path === path);
    const res = {
      code: null,
      payload: null,
      status(c) {
        this.code = c;
        return this;
      },
      json(p) {
        this.payload = p;
      },
    };
    await r.handler({ query: options.query ?? {} }, res);
    return res;
  };
  feed({
    updates: [
      { values: [{ path: "network.internet.state", value: "online" }] },
    ],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockOpenMeteo();
  try {
    const refreshRes = await call("/api/briefing/refresh", {
      query: { route: "r1" },
    });
    console.log(
      "REFRESH:",
      refreshRes.code,
      JSON.stringify(refreshRes.payload),
    );
    assert.equal(
      refreshRes.code,
      null,
      `refresh: ${JSON.stringify(refreshRes.payload)}`,
    );
    const res = await call("/api/briefing", { query: { route: "r1" } });
    assert.ok(res.payload?.payload, `serve: ${JSON.stringify(res.payload)}`);
    const payload = res.payload.payload;
    // The plan starts at the boat: first waypoint is the vessel
    // position, and the sailed leg (origin → 0.5°N) drops out
    assert.ok(
      Math.abs(payload.waypoints[0].lat - 0.5) < 0.01,
      `first waypoint ${payload.waypoints[0].lat}`,
    );
    assert.equal(payload.waypoints[0].distanceFromStartNm, 0);
    // Trim point stamped: ~30 nm along the original plan
    assert.ok(
      payload.trimmedFromNm > 25 && payload.trimmedFromNm < 35,
      `trimmedFromNm ${payload.trimmedFromNm}`,
    );
    // The remaining distance is what is left of the 90 nm leg
    const last = payload.waypoints.at(-1);
    assert.ok(
      Math.abs(last.distanceFromStartNm - 60) < 2,
      `remaining ${last.distanceFromStartNm}`,
    );

    // A reversed route navigates toward lower indices: same boat, the
    // plan now runs boat → 0.5° → origin
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: 1.0, longitude: 0 }
        : path === "navigation.course.activeRoute"
          ? {
              href: "/resources/routes/r1",
              pointIndex: 1,
              reverse: true,
            }
          : null;
    await call("/api/briefing/refresh", { query: { route: "r1" } });
    const reversed = await call("/api/briefing", { query: { route: "r1" } });
    const revPayload = reversed.payload.payload;
    assert.ok(
      Math.abs(revPayload.waypoints[0].lat - 1.0) < 0.01,
      `reversed start ${revPayload.waypoints[0].lat}`,
    );
    // Travel order: target 0.5° first, then the origin
    // Travel order: latitudes descend from the boat toward the origin
    // (the resampler may add even-spacing points between)
    const lats = revPayload.waypoints.map((w) => w.lat);
    assert.ok(
      lats.every((lat, i) => i === 0 || lat <= lats[i - 1] + 1e-9),
      `travel order ${JSON.stringify(lats)}`,
    );
    assert.ok(Math.abs(revPayload.waypoints.at(-1).lat) < 0.01);
    assert.ok(
      revPayload.trimmedFromNm > 55 && revPayload.trimmedFromNm < 65,
      `reversed trimmedFromNm ${revPayload.trimmedFromNm}`,
    );

    // Just engaged, heading to the first waypoint (pointIndex 0): no
    // waypoint is behind the boat, so the plan starts at the vessel
    // with nothing trimmed off. Regression: the trim used to read
    // raw[-1] and crashed the refresh with "Cannot read properties of
    // undefined (reading '1')" (502 on /api/briefing/refresh)
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? { latitude: -0.05, longitude: 0 }
        : path === "navigation.course.activeRoute"
          ? {
              href: "/resources/routes/r1",
              pointIndex: 0,
            }
          : null;
    const engagedRes = await call("/api/briefing/refresh", {
      query: { route: "r1" },
    });
    assert.equal(
      engagedRes.code,
      null,
      `engaged refresh: ${JSON.stringify(engagedRes.payload)}`,
    );
    const engaged = await call("/api/briefing", { query: { route: "r1" } });
    const engagedPayload = engaged.payload.payload;
    assert.ok(
      Math.abs(engagedPayload.waypoints[0].lat + 0.05) < 0.01,
      `engaged start ${engagedPayload.waypoints[0].lat}`,
    );
    assert.equal(engagedPayload.trimmedFromNm, 0);
    // The full plan follows the boat: last waypoint is the route end
    assert.ok(
      Math.abs(engagedPayload.waypoints.at(-1).lat - 1.5) < 0.01,
      `engaged end ${engagedPayload.waypoints.at(-1).lat}`,
    );

    // Same pointIndex 0 but no vessel position: no anchor for the
    // start — the full plan serves untrimmed
    app.getSelfPath = (path) =>
      path === "navigation.position"
        ? null
        : path === "navigation.course.activeRoute"
          ? {
              href: "/resources/routes/r1",
              pointIndex: 0,
            }
          : null;
    await call("/api/briefing/refresh", { query: { route: "r1" } });
    const untrimmed = await call("/api/briefing", { query: { route: "r1" } });
    const untrimmedPayload = untrimmed.payload.payload;
    assert.ok(
      Math.abs(untrimmedPayload.waypoints[0].lat) < 0.01,
      `untrimmed start ${untrimmedPayload.waypoints[0].lat}`,
    );
    assert.equal(untrimmedPayload.trimmedFromNm, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }

  plugin.stop();
});

test("metarea console: wrong-ocean entries lose the headline to zone bulletins", async () => {
  const { saveBulletinCache } = require("../plugin/bulletin-source.js");
  const northPacific = [
    "ZCZC 2",
    "HIGH SEAS FORECAST",
    "NWS OCEAN PREDICTION CENTER",
    "ISSUED BY NHC/TPC 150300 UTC",
    ".SYNOPSIS AND FORECAST.",
    "LOW 59N167W 1006 MB DRIFTING SE. N OF 50N BETWEEN 170W AND 180W.",
    "WINDS 20 TO 30 KT. SEAS 2.5 TO 4 M.",
    ".24 HOUR FORECAST LOW DISSIPATED AN.",
    "NNNN",
  ].join("\n");
  const fiji = [
    "FQPS01 NFFN 011200Z AUG 26",
    "ZCZC GA14",
    "NAVAREA XIV 114/26",
    "GALE WARNING",
    "DEVELOPING TROUGH T1 WITH SQUALLS AND GALES WITHIN 120NM",
    "EAST OF AXIS 16S 170E TO 20S 178W TO 25S 175W.",
    "EXPECT WINDS 35 KNOTS. ROUGH SEAS.",
    "NNNN",
  ].join("\n");

  const app = createMockApp();
  // The boat is in Tonga — 174.2 E, 19 S
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { value: { latitude: -19.0, longitude: 174.2 } }
      : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  // The cache holds the Fiji zone bulletin (older) and the North
  // Pacific feed (newest — what the old newest-wins meta served)
  await saveBulletinCache(app.getDataDirPath(), [
    {
      url: "https://api.weather.gov/products/types/HSF/locations/NP",
      fetchedAt: "2026-10-15T08:31:00.000Z",
      text: northPacific,
      source: "api",
    },
    {
      url: "tgftp://fqps01.nffn",
      fetchedAt: "2026-10-15T08:20:00.000Z",
      text: fiji,
      source: "spool",
      zone: 14,
    },
  ]);
  const r = app.getRoutes().find((x) => x.path === "/api/bulletin");
  const res = {
    payload: null,
    json(p) {
      this.payload = p;
    },
  };
  await r.handler({ query: {} }, res);
  const bulletin = res.payload;
  assert.ok(bulletin, "bulletin served");
  assert.ok(
    bulletin.bulletinText.includes("NAVAREA XIV"),
    "the Fiji bulletin owns the console headline",
  );
  assert.ok(
    !bulletin.bulletinText.includes("59N167W"),
    "no North Pacific text on the console",
  );
  assert.ok(
    !bulletin.blocks.some((b) => b.text.includes("59N167W")),
    "no North Pacific blocks on the console",
  );
  assert.ok(
    bulletin.blocks.some((b) => b.text.includes("TROUGH")),
    "the Fiji gale warning serves",
  );
  plugin.stop();
});

test("wider-area severe warnings ride the payload for the map (work doc #47)", async () => {
  // The TC Wati bulletin: a Neiafu vessel keeps the storm warning,
  // while the gale polygon 300 nm east is severe, geometric and
  // OFF the track — map context, not console noise
  const { saveBulletinCache } = require("../plugin/bulletin-source.js");
  const raw = readFileSync(
    join(__dirname, "fixtures", "bulletins", "fqps01-nffn-2026-10-16.txt"),
    "utf8",
  );
  const app = createMockApp();
  app.getSelfPath = (path) =>
    path === "navigation.position"
      ? { latitude: -18.65, longitude: -173.98 }
      : null;
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  await saveBulletinCache(app.getDataDirPath(), [
    {
      url: "tgftp://fqps01.nffn",
      fetchedAt: "2026-10-16T20:00:00.000Z",
      text: raw,
      source: "spool",
      zone: 14,
    },
  ]);
  const r = app.getRoutes().find((x) => x.path === "/api/bulletin");
  const res = {
    payload: null,
    json(p) {
      this.payload = p;
    },
  };
  await r.handler({ query: {} }, res);
  const bulletin = res.payload;
  assert.ok(bulletin, "bulletin served");
  // The console keeps the storm warning
  assert.ok(
    bulletin.blocks.some((b) => /TROPICAL CYCLONE WATI/.test(b.text)),
    "storm warning on the console",
  );
  assert.ok(
    !bulletin.blocks.some((b) => /GALE WARNING 011/.test(b.text)),
    "the distant gale stays off the console",
  );
  // ...and rides the wider list for the map
  assert.ok(Array.isArray(bulletin.wider), "wider list present");
  const gale = bulletin.wider.find((b) => /GALE WARNING 011/.test(b.text));
  assert.ok(gale, "the distant gale rides the wider list");
  assert.ok(gale.geometry, "wider block carries its geometry");
  assert.ok(
    !gale.text.includes("TROPICAL CYCLONE WATI"),
    "no duplicate of console blocks in wider",
  );
  plugin.stop();
});

test("routes listing: cached with stale-while-revalidate, distances active-only", async () => {
  const app = createMockApp();
  app.getSelfPath = (path) =>
    path === "navigation.course.activeRoute"
      ? { value: { href: "/resources/routes/r1" } }
      : null;
  let listCalls = 0;
  app.resourcesApi = {
    async getResource(resType, resId) {
      if (resType === "routes" && resId === "r1") {
        return {
          name: "Active crossing",
          feature: {
            geometry: {
              coordinates: [
                [0, 0],
                [0, 1.5],
              ],
            },
          },
        };
      }
      throw new Error("not found");
    },
    async listResources(resType) {
      if (resType === "routes") {
        listCalls += 1;
        return {
          r1: {
            name: "Active crossing",
            feature: {
              geometry: {
                coordinates: [
                  [0, 0],
                  [0, 1.5],
                ],
              },
            },
          },
          stale: {
            name: "Stale weather route",
            feature: {
              geometry: {
                coordinates: [
                  [0, 0],
                  [0, 2],
                ],
              },
            },
          },
        };
      }
      return {};
    },
  };
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  const call = async (path) => {
    const route = app.getRoutes().find((r) => r.path === path);
    const res = {
      payload: null,
      json(p) {
        this.payload = p;
      },
    };
    await route.handler({ query: {} }, res);
    return res;
  };
  // First call pays the listing once
  const first = await call("/api/routes");
  assert.equal(listCalls, 1);
  const active = first.payload.find((r) => r.id === "r1");
  assert.equal(active.active, true);
  assert.ok(active.distanceNm > 89 && active.distanceNm < 91);
  // Inactive routes serve name and id only: no distance computed for
  // the stale weather routes that accumulate beneath the API
  const stale = first.payload.find((r) => r.id === "stale");
  assert.equal(stale.active, false);
  assert.equal(stale.distanceNm, null);
  // Second call within the TTL serves the cache: no second listing
  await call("/api/routes");
  assert.equal(listCalls, 1);
  plugin.stop();
});

test("active hazard notifications serve from the plugin's own endpoint", async () => {
  // Work doc #30 webapp transport: the escalation's active list rides
  // GET /api/hazards/active (200 with an empty list when nothing is
  // active) — polling the Signal K REST notifications subtree instead
  // 404'd whenever no notification had ever been raised
  const app = createMockApp();
  const plugin = pluginFactory(app);
  plugin.start({});
  plugin.registerWithRouter(app.router);
  const route = app.getRoutes().find((r) => r.path === "/api/hazards/active");
  assert.ok(route, "hazards/active route registered");
  const res = {
    code: null,
    payload: null,
    status(code) {
      this.code = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
    },
  };
  await route.handler({}, res);
  assert.equal(res.code, null);
  assert.deepEqual(res.payload, { notifications: [] });
  plugin.stop();
});
