(() => {
  "use strict";

  const modes = ["normal", "early"];
  const finite = (values, size) => Array.isArray(values) && values.length === size && values.every(Number.isFinite);

  function open(data) {
    if (data?.schema !== "classroom-cooling-fluid.v2" || data.encoding !== "xor16+gzip" || data.replay_end_s !== 86400
        || data.sample_period_s !== 60 || data.power_interval_s !== 900
        || !finite([data.class_start_s, data.class_end_s, data.afternoon_start_s, data.afternoon_end_s,
          data.shared_end_s, data.threshold_c, data.scenario?.outdoor_max_c], 7)
        || !finite(data.color_range_c, 2) || data.color_range_c[1] <= data.color_range_c[0]
        || !finite([data.room_m?.width, data.room_m?.height, data.room_m?.depth], 3)
        || ![data.supply_m, data.return_m].every((vent) => finite(vent?.x, 2) && finite(vent?.y, 2))
        || !finite(data.window_m?.y, 2) || !finite(data.window_m?.z, 2)
        || !Array.isArray(data.seats) || data.seats.length !== 30
        || !data.seats.every((seat) => finite(seat?.position_m, 3))
        || !Array.isArray(data.velocity_grid_m) || data.velocity_grid_m.length !== 3
        || !data.velocity_grid_m.every((axis) => Array.isArray(axis) && axis.length >= 2
          && axis.every((point, i) => Number.isFinite(point) && (i === 0 || point > axis[i - 1])))
        || !Array.isArray(data.modes) || !Array.isArray(data.detail_windows) || !Array.isArray(data.chunks)) {
      throw new Error("Invalid classroom replay manifest");
    }
    const sections = [data.slices?.horizontal, data.slices?.vertical];
    if (!sections.every((slice) => finite(slice?.shape, 2) && finite(slice?.origin_m, 3)
        && slice.shape.every((value) => Number.isInteger(value) && value > 0 && value <= 100))
        || data.modes.length !== modes.length || !data.modes.every((mode, index) => mode?.id === modes[index]
          && finite(mode.power_kw, data.replay_end_s / data.power_interval_s)
          && finite(mode.hot_minutes_by_seat, data.seats.length)
          && finite([mode.energy_kwh, mode.afternoon_peak_kw, mode.allowed_at_s, mode.hot_seats_at_start,
            mode.worst_at_start_c], 5))) {
      throw new Error("Invalid classroom replay fields");
    }
    const sizes = sections.map(({ shape: [width, height] }) => width * height);
    const vectors = data.velocity_grid_m.reduce((size, axis) => size * axis.length, 3);
    const seats = data.seats.length;
    const bytes = 6 * seats + 2 * (sizes[0] + sizes[1] + vectors);
    if (Math.ceil(bytes / 4) * 4 !== data.record_bytes || data.velocity_units_per_mps !== 1000
        || data.seat_units_per_c !== 1_000_000) throw new Error("Invalid classroom replay record size");

    const expected = new Set();
    for (let second = 0; second <= data.replay_end_s; second += data.sample_period_s) expected.add(second);
    for (const window of data.detail_windows) {
      if (![window.start_s, window.event_s, window.end_s].every(Number.isInteger)
          || window.start_s < 0 || window.start_s >= window.event_s || window.event_s >= window.end_s
          || window.end_s > data.replay_end_s || window.end_s - window.start_s > 180) {
        throw new Error("Invalid classroom replay detail interval");
      }
      for (let second = window.start_s; second <= window.end_s; second += 1) expected.add(second);
    }

    const timeline = new Map();
    let previous = -1;
    for (const chunk of data.chunks) {
      if (!/^fluid-data-\d{5}-[a-f0-9]{12}\.js$/.test(chunk?.file) || !Array.isArray(chunk.times_s) || !chunk.times_s.length) {
        throw new Error("Invalid classroom replay chunk");
      }
      let offset = 0;
      for (const time of chunk.times_s) {
        if (time <= previous || !expected.delete(time)) throw new Error("Unexpected classroom replay time");
        timeline.set(time, { file: chunk.file, offset });
        offset += data.record_bytes * (time <= data.shared_end_s ? 1 : 2);
        previous = time;
      }
      chunk.recordedBytes = offset;
    }
    if (expected.size) throw new Error("Incomplete classroom replay times");

    const files = new Map(data.chunks.map((chunk) => [chunk.file, chunk]));
    const pendingScripts = new Map();
    const cache = new Map();
    globalThis.classroomCoolingFluidChunk = (file, encoded) => pendingScripts.get(file)?.(encoded);

    function readScript(file) {
      return new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = new URL(file, document.baseURI);
        let encoded;
        const timeout = setTimeout(() => finish(new Error(`Timed out loading ${file}`)), 12000);
        function finish(error) {
          clearTimeout(timeout);
          pendingScripts.delete(file);
          script.remove();
          if (error || typeof encoded !== "string") reject(error ?? new Error(`Empty replay chunk ${file}`));
          else resolve(encoded);
        }
        pendingScripts.set(file, (contents) => { encoded = contents; });
        script.onload = () => finish();
        script.onerror = () => finish(new Error(`Could not load ${file}`));
        document.head.append(script);
      });
    }

    function load(file) {
      let entry = cache.get(file);
      if (entry) cache.delete(file);
      else {
        entry = { ready: false };
        entry.buffer = (async () => {
          const encoded = await readScript(file);
          if (encoded.length > 2 * 1024 ** 2) throw new Error("Replay chunk exceeds its size budget");
          const compressed = Uint8Array.from(atob(encoded), (value) => value.charCodeAt(0));
          const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
          const buffer = await new Response(stream).arrayBuffer();
          const chunk = files.get(file);
          if (buffer.byteLength !== chunk.recordedBytes) throw new Error(`Invalid replay bytes in ${file}`);
          restoreRecords(buffer, chunk.times_s);
          entry.ready = true;
          for (const [oldFile, oldEntry] of cache) {
            if (cache.size <= 4) break;
            if (oldEntry.ready && oldFile !== file) cache.delete(oldFile);
          }
          return buffer;
        })().catch((error) => {
          cache.delete(file);
          throw error;
        });
      }
      cache.set(file, entry);
      return entry.buffer;
    }

    function restoreRecords(buffer, times) {
      const words = new Uint16Array(buffer);
      const size = data.record_bytes / 2;
      let offset = 0;
      let normal = -1;
      let early = -1;
      function append(previous) {
        const current = offset;
        if (previous >= 0) {
          for (let i = 0; i < size; i += 1) words[current + i] ^= words[previous + i];
        }
        offset += size;
        return current;
      }
      for (const time of times) {
        normal = append(normal);
        early = time <= data.shared_end_s ? normal : append(early);
      }
    }

    function frame(buffer, offset) {
      const seats_c = Float64Array.from(new Int32Array(buffer, offset, seats), (value) => value / data.seat_units_per_c);
      const seats_mps = Float64Array.from(new Uint16Array(buffer, offset + 4 * seats, seats),
        (value) => value / data.velocity_units_per_mps);
      const sectionOffset = offset + 6 * seats;
      return {
        seats_c, seats_mps,
        horizontal_c10: new Int16Array(buffer, sectionOffset, sizes[0]),
        vertical_c10: new Int16Array(buffer, sectionOffset + 2 * sizes[0], sizes[1]),
        velocity: new Int16Array(buffer, sectionOffset + 2 * (sizes[0] + sizes[1]), vectors),
      };
    }

    return {
      async at(time) {
        const entry = timeline.get(time);
        if (!entry) throw new Error(`Missing replay frame at ${time}`);
        const buffer = await load(entry.file);
        const normal = frame(buffer, entry.offset);
        return [normal, time <= data.shared_end_s ? normal : frame(buffer, entry.offset + data.record_bytes)];
      },
      prefetch(time) {
        const entry = timeline.get(time);
        if (entry) load(entry.file).catch(() => {});
      },
    };
  }

  globalThis.ClassroomFluidData = { open };
})();
