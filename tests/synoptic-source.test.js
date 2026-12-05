/**
 * Unit tests for the synoptic surface-analysis chart source (work
 * doc #11): zone+hour URL selection with 12Z boundaries, static
 * filenames, missing zones, TIFF→PNG conversion via the vendored
 * UTIF, cache/skip behaviour, and offline reads.
 *
 * @file synoptic-source.test.js
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const UTIF = require("../public/vendor/utif/UTIF.js");
const {
  chartUrlForZone,
  chartsForZones,
  loadSynoptic,
  saveIndex,
  loadSynopticFailure,
  loadSynopticMap,
  refreshSynoptics,
} = require("../plugin/synoptic-source.js");
const { convertChart, detectFormat } = require("../plugin/raster-convert.js");

function dataDir() {
  return mkdtempSync(join(tmpdir(), "synoptic-"));
}

/** Builds a tiny uncompressed RGBA TIFF as agencies would ship. */
function fixtureTif(width = 8, height = 4) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const value = i % 3 === 0 ? 0 : 255; // black/white line art
    rgba[i * 4] = value;
    rgba[i * 4 + 1] = value;
    rgba[i * 4 + 2] = value;
    rgba[i * 4 + 3] = 255;
  }
  return Buffer.from(UTIF.encodeImage(rgba, width, height));
}

describe("chart URL selection", () => {
  const map = loadSynopticMap();

  test("hour boundaries pick 00Z before noon, 12Z from noon", () => {
    const map2 = {
      14: {
        name: "x",
        source: "t",
        hours: {
          "00": "http://a/00.TIF",
          12: "http://a/12.TIF",
        },
      },
    };
    const before = chartUrlForZone(map2, 14, new Date("2026-09-27T11:59:00Z"));
    const at = chartUrlForZone(map2, 14, new Date("2026-09-27T12:00:00Z"));
    assert.equal(before.url ?? before.urls[0], "http://a/00.TIF");
    assert.equal(before.validHour, "00");
    assert.equal(at.urls[0], "http://a/12.TIF");
    assert.equal(at.validHour, "12");
  });

  test("zone 14 ladder: MetService first, BoM difacs fallback", () => {
    const at = chartUrlForZone(map, 14, new Date("2026-09-27T12:00:00Z"));
    assert.equal(at.validHour, "12");
    assert.deepEqual(
      at.urls.map((u) => new URL(u).host),
      ["alerts.metservice.com", "reg.bom.gov.au"],
    );
    assert.match(at.urls[1], /IDX0532\.gif$/);
    // The 00Z ladder falls back to the 00Z BoM analysis, and the stale
    // tgftp PPBA88/89 relics (byte-identical to the Eastern Pacific
    // PPBA11 chart) stay out of every ladder
    const before = chartUrlForZone(map, 14, new Date("2026-09-27T11:00:00Z"));
    assert.match(before.urls[1], /IDX0032\.gif$/);
    for (const pick of [at, before]) {
      for (const url of pick.urls) {
        assert.doesNotMatch(url, /PPBA(88|89)\.TIF$/);
      }
    }
  });

  test("static filenames skip the hour logic", () => {
    const pick = chartUrlForZone(map, 11, new Date("2026-09-27T18:00:00Z"));
    assert.match(pick.urls[0], /PJAA99\.TIF$/);
    assert.equal(pick.validHour, "static");
  });

  test("missing hour variant falls back, missing zones resolve-and-skip", () => {
    const map2 = {
      3: { name: "x", source: "t", hours: { "00": "http://a/00.TIF" } },
    };
    // From 12Z with no 12Z variant: falls back to the 00Z chart
    const pick = chartUrlForZone(map2, 3, new Date("2026-09-27T18:00:00Z"));
    assert.deepEqual(pick.urls, ["http://a/00.TIF"]);
    assert.equal(pick.validHour, "00");
    assert.equal(chartUrlForZone(map2, 14), null); // not in this map
    assert.deepEqual(chartsForZones(map2, [3, 14]), [
      { zone: 3, urls: ["http://a/00.TIF"], validHour: "00" },
    ]);
  });
});

describe("conversion and cache", () => {
  test("tiff converts to grayscale png; gif passes through as-is", () => {
    const png = convertChart(fixtureTif());
    assert.equal(detectFormat(png.bytes), "png");
    assert.equal(png.converted, true);
    assert.equal(png.width, 8);
    assert.equal(png.height, 4);

    // BoM difacs GIF: cached as-is, size read from the header
    const gif = Buffer.concat([
      Buffer.from("GIF89a"),
      Buffer.from([12, 0, 6, 0]), // 12x6 logical screen
      Buffer.from("trailer bytes would follow"),
    ]);
    const passthrough = convertChart(gif);
    assert.equal(passthrough.format, "gif");
    assert.equal(passthrough.converted, false);
    assert.equal(passthrough.width, 12);
    assert.equal(passthrough.height, 6);
    assert.equal(passthrough.bytes, gif);

    assert.equal(convertChart(Buffer.from("NOT AN IMAGE")), null);
  });

  test("refresh fetches, caches, then skips the same chart", async () => {
    const dir = dataDir();
    let fetches = 0;
    const fetchImpl = async () => {
      fetches++;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => fixtureTif(16, 8),
      };
    };
    const zones = [11]; // static URL entry
    const first = await refreshSynoptics({
      dataDir: dir,
      zones,
      fetchImpl,
    });
    assert.deepEqual(first.fetched, [11]);
    assert.equal(fetches, 1);
    assert.ok(existsSync(join(dir, "synoptic-11.png")));
    const cached = await loadSynoptic(dir, 11);
    assert.equal(cached.format, "png");
    assert.equal(detectFormat(cached.bytes), "png");
    assert.ok(cached.fetchedAt);

    const second = await refreshSynoptics({
      dataDir: dir,
      zones,
      fetchImpl,
    });
    assert.deepEqual(second.skipped, [11]);
    assert.equal(fetches, 1);
  });

  test("a cached chart from a retired candidate refetches", async () => {
    const dir = dataDir();
    let fetches = 0;
    const fetchImpl = async () => {
      fetches++;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => fixtureTif(16, 8),
      };
    };
    // Pre-seed a cache entry fetched from a mirror that has since left
    // the ladder (the retired PPBA88 relic scenario)
    await saveIndex(dir, {
      11: {
        url: "https://tgftp.nws.noaa.gov/fax/PJAA99.TIF",
        fetchedFrom: "https://tgftp.nws.noaa.gov/fax/RETIRED.TIF",
        validHour: "static",
        file: "synoptic-11.png",
        format: "png",
      },
    });
    const result = await refreshSynoptics({
      dataDir: dir,
      zones: [11],
      fetchImpl,
    });
    assert.deepEqual(result.fetched, [11]);
    assert.equal(fetches, 1);
  });

  test("failed charts are isolated and the cache survives", async () => {
    const dir = dataDir();
    const fetchImpl = async (url) => {
      // Zone 1: both hour variants serve; zone 11: 404s
      if (/PPV[AE]89/.test(String(url))) {
        return { ok: true, status: 200, arrayBuffer: async () => fixtureTif() };
      }
      return { ok: false, status: 404, statusText: "Not Found" };
    };
    const result = await refreshSynoptics({
      dataDir: dir,
      zones: [1, 11], // 11 fails
      fetchImpl,
    });
    assert.deepEqual(result.fetched, [1]);
    assert.deepEqual(
      result.failed.map((f) => f.zone),
      [11],
    );
    assert.match(result.failed[0].error, /404/);
    assert.ok(await loadSynoptic(dir, 1));
    assert.equal(await loadSynoptic(dir, 11), null);
    // The failure note is recorded for the 404 hint…
    const failure = await loadSynopticFailure(dir, 11);
    assert.match(failure.error, /404/);
    // …and a later successful refresh clears it (audit fix): a stale
    // note must not ride a current cache's "no chart" answer
    const ok = await refreshSynoptics({
      dataDir: dir,
      zones: [11],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => fixtureTif(16, 8),
      }),
    });
    assert.deepEqual(ok.fetched, [11]);
    assert.equal(await loadSynopticFailure(dir, 11), null);
  });

  test("a skipped cycle (same chart cached) also clears a stale failure note", async () => {
    const dir = dataDir();
    // Seed a failure note directly, then land the chart on a refresh
    const failing = await refreshSynoptics({
      dataDir: dir,
      zones: [11],
      fetchImpl: async () => ({ ok: false, status: 404, statusText: "Nope" }),
    });
    assert.deepEqual(
      failing.failed.map((f) => f.zone),
      [11],
    );
    const ok = await refreshSynoptics({
      dataDir: dir,
      zones: [11],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => fixtureTif(16, 8),
      }),
    });
    assert.deepEqual(ok.fetched, [11]);
    // Same-chart skip must not resurrect the note either
    const skip = await refreshSynoptics({
      dataDir: dir,
      zones: [11],
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.deepEqual(skip.skipped, [11]);
    assert.equal(await loadSynopticFailure(dir, 11), null);
  });
});

test("converted chart output is a well-formed grayscale PNG", () => {
  const { bytes: png } = convertChart(fixtureTif(6, 3));
  assert.deepEqual(
    [...png.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
  assert.equal(png.readUInt32BE(16), 6); // width
  assert.equal(png.readUInt32BE(20), 3); // height
  assert.equal(png[25], 0); // bit depth 8
  assert.equal(png[26], 0); // color type: grayscale
  // IDAT chunk follows the IHDR: inflate it and check the filtered
  // raw size (height * (filter byte + width))
  const dataLen = png.readUInt32BE(33);
  assert.equal(png.toString("ascii", 37, 41), "IDAT");
  const raw = require("node:zlib").inflateSync(png.subarray(41, 41 + dataLen));
  assert.equal(raw.length, 3 * (6 + 1));
});
