(() => {
  "use strict";

  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  function interpolate(a, b, fraction) {
    return { x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction };
  }

  function projection(point, from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const portion = Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / (dx * dx + dy * dy)));
    return interpolate(from, to, portion);
  }

  function searchLeg(from, to) {
    const length = distance(from, to);
    if (!length) return { from, to };
    const reverse = from.x > to.x || (from.x === to.x && from.y > to.y);
    const sign = reverse ? -1 : 1;
    const x = sign * (to.x - from.x) / length;
    const y = sign * (to.y - from.y) / length;
    const start = reverse ? to : from;
    const offset = x * start.y - y * start.x;
    // Shared subsegments use the same line even when their endpoints differ.
    const key = [x, y, offset].map((value) => Math.round(value * 1e8)).join(",");
    return { from, to, line: { key, x, y } };
  }

  function network({ nodes, edges, speeds }, multiplier) {
    const ids = Object.keys(nodes);
    const link = (from, to, surface) => ({ from, to, minutes: distance(from, to) * multiplier / speeds[surface] });
    const paths = Object.fromEntries(ids.map((a) => [a, Object.fromEntries(ids.map((b) => [b, {
      segments: [], minutes: a === b ? 0 : Infinity,
    }]))]));
    const lines = edges.map(({ from, to, surface }) => {
      const line = link(nodes[from], nodes[to], surface);
      paths[from][to] = { segments: [line], minutes: line.minutes };
      paths[to][from] = { segments: [{ ...line, from: line.to, to: line.from }], minutes: line.minutes };
      return { from, to, surface };
    });
    for (const via of ids) {
      for (const from of ids) {
        for (const to of ids) {
          const a = paths[from][via];
          const b = paths[via][to];
          if (a.minutes + b.minutes < paths[from][to].minutes) {
            paths[from][to] = { segments: [...a.segments, ...b.segments], minutes: a.minutes + b.minutes };
          }
        }
      }
    }

    const cache = new WeakMap();
    function approaches(point) {
      if (cache.has(point)) return cache.get(point);
      const projections = lines.map(({ from, to }) => projection(point, nodes[from], nodes[to]));
      const byNode = Object.fromEntries(ids.map((id) => {
        const segment = link(point, nodes[id], "cross");
        return [id, { minutes: segment.minutes, segments: [segment] }];
      }));
      for (const [index, { from, to, surface }] of lines.entries()) {
        const at = projections[index];
        const approach = link(point, at, "cross");
        for (const id of [from, to]) {
          const along = link(at, nodes[id], surface);
          if (approach.minutes + along.minutes < byNode[id].minutes) {
            byNode[id] = { minutes: approach.minutes + along.minutes, segments: [approach, along] };
          }
        }
      }
      const result = { projections, byNode };
      cache.set(point, result);
      return result;
    }
    const travelCache = new WeakMap();
    function travel(from, to) {
      let destinations = travelCache.get(from);
      if (!destinations) {
        destinations = new WeakMap();
        travelCache.set(from, destinations);
      }
      if (destinations.has(to)) return destinations.get(to);
      const direct = link(from, to, "cross");
      let best = { segments: [direct], minutes: direct.minutes };
      const start = approaches(from);
      const end = approaches(to);
      for (const [i, { surface }] of lines.entries()) {
        const a = start.projections[i];
        const b = end.projections[i];
        const segments = [link(from, a, "cross"), link(a, b, surface), link(b, to, "cross")];
        const minutes = segments.reduce((sum, segment) => sum + segment.minutes, 0);
        if (minutes < best.minutes) best = { segments, minutes };
      }
      for (const a of ids) {
        for (const b of ids) {
          const head = start.byNode[a];
          const middle = paths[a][b];
          const tail = end.byNode[b];
          const minutes = head.minutes + middle.minutes + tail.minutes;
          if (minutes < best.minutes) {
            const back = tail.segments.toReversed().map((segment) => ({ ...segment, from: segment.to, to: segment.from }));
            best = { minutes, segments: [...head.segments, ...middle.segments, ...back] };
          }
        }
      }
      destinations.set(to, best);
      return best;
    }
    return { travel };
  }

  function schedule({ position, available, dog, entry }, task, graph, speeds, factor) {
    if (!task) return { position, available, dog, entry, task: null, segments: [], begin: available, travel: 0 };
    const legs = task.legs ?? task.points.slice(1).map((to, index) => searchLeg(task.points[index], to));
    const access = graph.travel(position, legs[0].from);
    const assignment = task.label ?? task.name;
    let start = available;
    const segments = [];
    function append(from, to, minutes, mode, line) {
      if (!(minutes > 0)) return;
      const end = start + minutes;
      segments.push({ from, to, start, end, mode, line, assignment });
      start = end;
    }
    for (const { from, to, minutes } of access.segments) append(from, to, minutes, "move");
    let positionOnRoute = legs[0].from;
    for (const { from, to, line } of legs) {
      if (distance(positionOnRoute, from) > 0) {
        for (const part of graph.travel(positionOnRoute, from).segments) append(part.from, part.to, part.minutes, "move");
      }
      append(from, to, distance(from, to) * factor / speeds[task.mode], task.mode, line);
      positionOnRoute = to;
    }
    return { position, available, dog, entry, task, segments, begin: available + access.minutes, travel: access.minutes };
  }

  function positionAt(path, time) {
    if (time <= path.available) return path.position;
    for (const { from, to, start, end } of path.segments) {
      if (time < end) return interpolate(from, to, (time - start) / (end - start));
    }
    return path.segments.at(-1)?.to ?? path.position;
  }

  function clip(segment, begin, end) {
    const a = Math.max(begin, segment.start);
    const b = Math.min(end, segment.end);
    if (b <= a) return null;
    const scale = segment.end - segment.start;
    return {
      ...segment, start: a, end: b,
      from: interpolate(segment.from, segment.to, (a - segment.start) / scale),
      to: interpolate(segment.from, segment.to, (b - segment.start) / scale),
    };
  }

  function continuation(path, time) {
    const following = path.followUp && path.followUp.available <= time ? path.followUp : null;
    const begin = following?.begin ?? path.begin;
    return {
      ...path, task: following?.task ?? path.task, followUp: following ? null : path.followUp,
      expanding: following ? following.expanding : path.expanding,
      begin, position: positionAt(path, time), available: Math.max(time, path.available),
      segments: path.segments.flatMap((segment) => clip(segment, time, Infinity) ?? []),
      travel: Math.max(0, begin - Math.max(time, path.available)), kept: true,
    };
  }

  const api = { distance, interpolate, projection, searchLeg, network, schedule, positionAt, clip, continuation };

  if (typeof module === "object" && module.exports) module.exports = api;
  else ((globalThis.Kakudo ??= {}).search ??= {}).routes = api;
})();
