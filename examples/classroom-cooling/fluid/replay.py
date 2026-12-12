"""Pack the sampled OpenFOAM fields for offline playback."""

from base64 import b64encode
from gzip import compress
from hashlib import sha256
import json
from tempfile import NamedTemporaryFile
from pathlib import Path

import numpy as np

from fluid.scenario import sample_times


VELOCITY_SCALE = 1000
SEAT_SCALE = 1_000_000
MAX_CHUNK = 2 * 1024**2


def layout(inputs):
    temperature_count = sum(np.prod(section["shape"]) for section in inputs["slices"].values())
    vector_count = 3 * np.prod([len(axis) for axis in inputs["velocity_grid_m"]])
    size = 6 * len(inputs["seats"]) + 2 * (temperature_count + vector_count)
    return int(size + (-size % 4))


def frames(inputs, result, times):
    count = len(inputs["seats"])
    size = layout(inputs)
    for time in times:
        temperatures = result["probe_c"][time]
        vectors = result["probe_u"][time]
        speed = np.linalg.norm(vectors[-3 * count:].reshape(count, 3), axis=1)
        sections = np.rint(10 * temperatures[:-count]).astype("<i2")
        velocity = np.rint(VELOCITY_SCALE * vectors[:-3 * count]).astype("<i2")
        seats = np.rint(SEAT_SCALE * temperatures[-count:]).astype("<i4")
        seat_speed_mm_s = np.rint(VELOCITY_SCALE * speed).astype("<u2")
        # All values are little-endian. Order and padding match fluid-data.js.
        block = b"".join(sample.tobytes() for sample in (seats, seat_speed_mm_s, sections, velocity))
        if len(block) != size and len(block) != size - 2:
            raise ValueError(f"Unexpected replay record size at {time} s")
        yield block.ljust(size, b"\0")


def json_text(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        handle.write(text)
    try:
        temporary.chmod(0o644)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def chunks(output, inputs, normal, early, times):
    common = inputs["shared_end_s"]
    records = []
    # XOR adjacent records within each mode, with a fresh base for every file.
    previous_normal = previous_early = np.zeros(layout(inputs) // 2, dtype="<u2")
    for time, standard, precool in zip(times, frames(inputs, normal, times), frames(inputs, early, times), strict=True):
        if time <= common and standard != precool:
            raise ValueError(f"The two operating plans differ before splitting at {time} s")
        current_normal = np.frombuffer(standard, dtype="<u2")
        records.append((current_normal ^ previous_normal).astype("<u2", copy=False).tobytes())
        previous_normal = current_normal
        if time <= common:
            previous_early = current_normal
        else:
            current_early = np.frombuffer(precool, dtype="<u2")
            records.append((current_early ^ previous_early).astype("<u2", copy=False).tobytes())
            previous_early = current_early
    compressed = compress(b"".join(records), compresslevel=6, mtime=0)
    encoded = b64encode(compressed).decode("ascii")
    first = times[0]
    tag = sha256(compressed).hexdigest()[:12]
    name = f"fluid-data-{first:05d}-{tag}.js"
    text = f'window.classroomCoolingFluidChunk("{name}","{encoded}");\n'
    if len(text) > MAX_CHUNK and len(times) > 1:
        middle = len(times) // 2
        yield from chunks(output, inputs, normal, early, times[:middle])
        yield from chunks(output, inputs, normal, early, times[middle:])
        return
    if len(text) > MAX_CHUNK:
        raise ValueError(f"Single replay record at {first} s exceeds the chunk budget")
    write(output.parent / name, text)
    yield {"file": name, "times_s": times, "bytes": len(text)}


def mode_summary(inputs, mode, result):
    seats = len(inputs["seats"])
    class_s = inputs["class_start_s"]
    class_end = inputs["class_end_s"]
    threshold = inputs["threshold_c"]
    teaching_minutes = range(class_s, class_end, inputs["sample_period_s"])
    seat_values = np.vstack([result["probe_c"][when][-seats:] for when in teaching_minutes])
    above = (np.rint(seat_values * SEAT_SCALE) > threshold * SEAT_SCALE)
    return {
        "id": mode["id"], "allowed_at_s": mode["allowed_at_s"], "power_kw": mode["power_kw"],
        "energy_kwh": mode["energy_kwh"], "afternoon_peak_kw": mode["afternoon_peak_kw"],
        "hot_seats_at_start": int(above[0].sum()), "worst_at_start_c": float(seat_values[0].max()),
        "hot_minutes_by_seat": above.sum(axis=0).tolist(),
        "verification": {key: result[key] for key in ("cells", "calculation_seconds", "flow_error", "cooling_error", "heat_error")},
    }


def save(output, inputs, reference, generation):
    payload = {key: inputs[key] for key in (
        "schema", "scenario", "room_m", "window_m", "supply_m", "return_m", "seats", "slices", "velocity_grid_m",
        "color_range_c", "threshold_c", "class_start_s", "class_end_s", "afternoon_start_s", "afternoon_end_s",
        "replay_end_s", "shared_end_s", "sample_period_s", "power_interval_s", "detail_windows",
    )}
    payload.update(generation=generation, encoding="xor16+gzip", record_bytes=layout(inputs), velocity_units_per_mps=VELOCITY_SCALE,
                   seat_units_per_c=SEAT_SCALE)
    payload["modes"] = [mode_summary(inputs, mode, reference[mode["id"]]) for mode in inputs["modes"]]
    end = inputs["replay_end_s"]
    times = sample_times(inputs, 0, end)
    payload["chunks"] = [
        item for hour in range(end // 3600)
        for item in chunks(output, inputs, reference["normal"], reference["early"],
                           [time for time in times if min(end // 3600 - 1, time // 3600) == hour])
    ]
    write(output, "// Generated by fluid/generate.py.\nwindow.classroomCoolingFluid = " + json_text(payload) + ";\n")
    size = output.stat().st_size + sum(chunk["bytes"] for chunk in payload["chunks"])
    print(f"Wrote {output} and {len(payload['chunks'])} replay chunks ({size:,} bytes)", flush=True)
