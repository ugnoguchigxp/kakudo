const crowdCtmModel = (() => {
  "use strict";

  const local = typeof module === "object" && module.exports;
  const fundamental = local ? require("./fundamental.js") : crowdFundamental;
  const network = local ? require("./network.js") : globalThis.Kakudo.crowd.network;

  const EPS = 1e-12;

  function mulberry32(seed) {
    let a = (Number(seed) || 1) >>> 0;
    return function next() {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function gaussianSample(rng) {
    const u1 = Math.max(1e-9, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  function computeDynamicCosts(graph, cellDensity, hubOccupancy, params, dynamicSettings) {
    const { v0, rhoMax } = params;
    const congestionPenalty = dynamicSettings.congestionPenalty ?? 1.8;
    const queueWeight = dynamicSettings.queueWeight ?? 1.0;

    // Effective link travel time based on current cell densities
    const linkCost = new Float64Array(graph.links.length);
    for (let i = 0; i < graph.links.length; i += 1) {
      const link = graph.links[i];
      if (link.closed) {
        linkCost[i] = Infinity;
        continue;
      }
      const cells = cellDensity[i];
      let sumSpeedInv = 0;
      let peakRho = 0;
      for (let c = 0; c < cells.length; c += 1) {
        const rho = cells[c];
        if (rho > peakRho) peakRho = rho;
        const v = Math.max(0.14 * v0, fundamental.weidmannSpeed(rho, params));
        sumSpeedInv += link.dx / v;
      }
      const ratio = Math.min(1, peakRho / Math.max(0.5, rhoMax));
      linkCost[i] = sumSpeedInv * (1 + congestionPenalty * ratio * ratio);
    }

    const distToHub = {};
    const dynamicNext = {};
    for (let hIdx = 0; hIdx < graph.hubs.length; hIdx += 1) {
      const hub = graph.hubs[hIdx];
      const hubWaitSec = queueWeight * (hubOccupancy[hIdx] / Math.max(0.1, hub.serviceRatePerSec) + hub.headwaySec * 0.35);
      const dist = {};
      for (const n of graph.nodeList) dist[n.id] = Infinity;
      dist[hub.id] = hubWaitSec;
      const visited = new Set();
      while (visited.size < graph.nodeList.length) {
        let bestId = null;
        let bestD = Infinity;
        for (const n of graph.nodeList) {
          if (!visited.has(n.id) && dist[n.id] < bestD) {
            bestD = dist[n.id];
            bestId = n.id;
          }
        }
        if (!bestId) break;
        visited.add(bestId);
        const cur = graph.nodes.get(bestId);
        for (const inLink of cur.inLinks) {
          if (inLink.closed) continue;
          const cand = dist[bestId] + linkCost[inLink.index];
          if (cand < dist[inLink.from]) {
            dist[inLink.from] = cand;
          }
        }
      }
      distToHub[hub.id] = dist;

      const nodeChoices = {};
      for (const n of graph.nodeList) {
        const cands = [];
        for (const outLink of n.outLinks) {
          if (outLink.closed) continue;
          const downstreamDist = dist[outLink.to];
          if (!Number.isFinite(downstreamDist)) continue;
          // Strict potential drop guarantees DAG (no routing cycles)
          if (downstreamDist + 1e-6 >= dist[n.id]) continue;
          cands.push({
            linkId: outLink.id,
            linkIndex: outLink.index,
            to: outLink.to,
            costSec: linkCost[outLink.index] + downstreamDist,
          });
        }
        cands.sort((a, b) => a.costSec - b.costSec);
        nodeChoices[n.id] = cands;
      }
      dynamicNext[hub.id] = nodeChoices;
    }

    return { distToHub, dynamicNext, linkCost };
  }

  function computeSplitMap(graph, choicesByHub, splitBeta, maxChoices = 3) {
    // Returns Map<nodeId, Array<Array<{linkIndex, weight}>>> indexed by hubIdx
    const split = new Map();
    for (const node of graph.nodeList) {
      if (node.kind === "hub") continue;
      const perHub = new Array(graph.hubs.length);
      for (let hIdx = 0; hIdx < graph.hubs.length; hIdx += 1) {
        const hub = graph.hubs[hIdx];
        const choices = (choicesByHub[hub.id]?.[node.id] ?? []).slice(0, maxChoices);
        if (choices.length === 0) {
          perHub[hIdx] = [];
          continue;
        }
        if (choices.length === 1 || splitBeta >= 50) {
          perHub[hIdx] = [{ linkIndex: choices[0].linkIndex ?? graph.linkById.get(choices[0].linkId).index, weight: 1 }];
          continue;
        }
        const minCost = choices[0].costSec;
        let sumW = 0;
        const raw = [];
        for (const ch of choices) {
          const linkObj = graph.linkById.get(ch.linkId);
          const capBoost = Math.pow(linkObj.widthM / 8, 0.45);
          const w = capBoost * Math.exp(-splitBeta * ((ch.costSec - minCost) / 120));
          raw.push({ linkIndex: linkObj.index, weight: w });
          sumW += w;
        }
        perHub[hIdx] = raw.map((item) => ({ linkIndex: item.linkIndex, weight: sumW > 0 ? item.weight / sumW : 1 / raw.length }));
      }
      split.set(node.id, perHub);
    }
    return split;
  }

  function computeTargetHubShares(graph, distToHub, routeWeight, acceptShare) {
    // Base shares: graph.zoneHubDemand; shifted shares: capacity-weighted & cost-weighted
    const result = {};
    for (const zone of graph.zones) {
      const base = graph.zoneHubDemand[zone.id];
      if (routeWeight <= 0 || acceptShare <= 0) {
        result[zone.id] = { ...base };
        continue;
      }
      let sumCap = 0;
      const capRaw = {};
      for (const hub of graph.hubs) {
        const d = distToHub[hub.id]?.[zone.id] ?? Infinity;
        if (!Number.isFinite(d)) {
          capRaw[hub.id] = 0;
          continue;
        }
        const w = Math.pow(hub.serviceRatePerSec, 1.15) * Math.exp(-d / (460 + 260 * routeWeight));
        capRaw[hub.id] = w;
        sumCap += w;
      }
      const blended = {};
      let sumB = 0;
      for (const hub of graph.hubs) {
        const capShare = sumCap > 0 ? capRaw[hub.id] / sumCap : 0;
        const val = (1 - acceptShare) * (base[hub.id] ?? 0) + acceptShare * (routeWeight * capShare + (1 - routeWeight) * (base[hub.id] ?? 0));
        blended[hub.id] = val;
        sumB += val;
      }
      for (const hub of graph.hubs) {
        blended[hub.id] = sumB > 0 ? blended[hub.id] / sumB : 0;
      }
      result[zone.id] = blended;
    }
    return result;
  }

  function buildNaturalSchedule(graph, settings, numSteps, dtSec, rng) {
    // Identical natural departure curve across all policies for a given seed and settings
    const meanSec = Math.max(60, Number(settings.departureMeanMin ?? 10) * 60);
    const spreadSec = Math.max(60, Number(settings.departureSpreadMin ?? 8) * 60);
    const zoneJitter = graph.zones.map(() => 1 + 0.04 * gaussianSample(rng));
    const maxNaturalStep = Math.min(numSteps - 1, Math.ceil((meanSec + 3.5 * spreadSec) / dtSec));

    const schedule = graph.zones.map((zone, zIdx) => {
      const weights = new Float64Array(numSteps);
      let sumW = 0;
      for (let k = 0; k <= maxNaturalStep; k += 1) {
        const t = (k + 0.5) * dtSec;
        const z = (t - meanSec * zoneJitter[zIdx]) / spreadSec;
        const noise = Math.max(0.75, 1 + 0.08 * gaussianSample(rng));
        const w = Math.exp(-0.5 * z * z) * noise;
        weights[k] = w;
        sumW += w;
      }
      const arrivals = new Float64Array(numSteps);
      if (sumW > 0 && zone.population > 0) {
        for (let k = 0; k <= maxNaturalStep; k += 1) {
          arrivals[k] = (zone.population * weights[k]) / sumW;
        }
      }
      return arrivals;
    });
    return schedule;
  }

  function applyStaggerAndDestination(graph, naturalSchedule, settings, policyConfig, numSteps, dtSec) {
    const H = graph.hubs.length;
    const compliance = Math.min(1, Math.max(0, Number(settings.complianceRate ?? 0.75)));
    const modeAccept = Math.min(1, Math.max(0, Number(settings.modeShiftAcceptance ?? 0.55)));
    const acceptTotal = compliance * modeAccept;
    const staggerMap = policyConfig.staggerMin ?? {};
    const routeWeight = policyConfig.routeWeight ?? 0;

    // Two behavioral classes per destination hub:
    // commodities 0..H-1: non-compliant (static shortest path, baseline hub)
    // commodities H..2H-1: compliant (guided route/hub)
    const hubShares = computeTargetHubShares(graph, graph.distToHub, routeWeight, 1.0);

    // Build per-zone, per-step, per-commodity release array
    const release = graph.zones.map(() => Array.from({ length: numSteps }, () => new Float64Array(2 * H)));
    const zoneTotal = new Float64Array(graph.zones.length);
    let guidanceWaitPersonSec = 0;
    let unreachableCount = 0;

    for (let zIdx = 0; zIdx < graph.zones.length; zIdx += 1) {
      const zone = graph.zones[zIdx];
      const baseShares = graph.zoneHubDemand[zone.id];
      const altShares = hubShares[zone.id];
      const delayMin = Math.max(0, Number(staggerMap[zone.id] ?? 0));
      const delaySteps = Math.round((delayMin * 60) / dtSec);

      const zoneReachable = graph.hubs.some((h) => Number.isFinite(graph.distToHub[h.id]?.[zone.id]));
      if (!zoneReachable) {
        unreachableCount += zone.population;
      }

      const nat = naturalSchedule[zIdx];
      for (let k = 0; k < numSteps; k += 1) {
        const mass = nat[k];
        if (mass <= 0) continue;
        zoneTotal[zIdx] += mass;

        const nonCompMass = mass * (1 - compliance);
        const compSameDestMass = mass * compliance * (1 - modeAccept);
        const compShiftDestMass = mass * acceptTotal;

        // Non-compliant class departs at step k with baseline hub choice
        for (let hIdx = 0; hIdx < H; hIdx += 1) {
          const hid = graph.hubs[hIdx].id;
          release[zIdx][k][hIdx] += nonCompMass * (baseShares[hid] ?? 0);
        }

        // Compliant class departs at k + delaySteps (clamped within horizon)
        const targetStep = Math.min(numSteps - 1, k + delaySteps);
        const actualWaitSec = (targetStep - k) * dtSec;
        guidanceWaitPersonSec += (compSameDestMass + compShiftDestMass) * actualWaitSec;

        for (let hIdx = 0; hIdx < H; hIdx += 1) {
          const hid = graph.hubs[hIdx].id;
          release[zIdx][targetStep][H + hIdx] += compSameDestMass * (baseShares[hid] ?? 0) + compShiftDestMass * (altShares[hid] ?? 0);
        }
      }
    }

    return { release, guidanceWaitPersonSec, unreachableCount, compliance, modeAccept };
  }

  function simulate(settings, policyConfig = {}, options = {}) {
    const dtSec = Math.max(2, Number(options.dt ?? 15));
    const cellLength = Math.max(15, Number(options.cellLength ?? 50));
    const horizonMin = Math.max(60, Number(options.horizonMin ?? 240));
    const recordFrames = options.recordFrames !== false;
    const frameIntervalSec = Math.max(dtSec, Number(options.frameIntervalSec ?? 60));

    const transitMultiplier = policyConfig.transitBoost ? (Number(settings.transitBoostPct ?? 135) / 100) : 1;
    const graph = options.customGraph ?? network.buildGraph(options.geometry, settings, { cellLength, transitMultiplier });
    const params = graph.fundamentalParams;
    const H = graph.hubs.length;
    const C = 2 * H; // 0..H-1: non-compliant, H..2H-1: compliant

    const numSteps = Math.round((horizonMin * 60) / dtSec);
    const minDx = graph.links.reduce((m, l) => Math.min(m, l.dx), Infinity);
    const substeps = Math.max(1, Math.ceil((params.v0 * dtSec) / (0.85 * Math.max(5, minDx))));
    const subDt = dtSec / substeps;

    const rng = mulberry32(settings.seed ?? 20261205);
    const naturalSchedule = options.naturalSchedule ?? buildNaturalSchedule(graph, settings, numSteps, dtSec, rng);
    const { release, guidanceWaitPersonSec, unreachableCount } = applyStaggerAndDestination(
      graph,
      naturalSchedule,
      settings,
      policyConfig,
      numSteps,
      dtSec
    );

    // Unreleased tracker for exact mass accounting
    const totalPeople = graph.totalPeople;
    const unreleased = new Float64Array(graph.zones.length);
    for (let z = 0; z < graph.zones.length; z += 1) {
      unreleased[z] = graph.zones[z].population;
    }

    // State arrays
    const zoneQueue = graph.zones.map(() => new Float64Array(C));
    const nodeOcc = graph.intersections.map(() => new Float64Array(C));
    const hubOcc = new Float64Array(H);

    const linkOcc = graph.links.map((l) => Array.from({ length: l.numCells }, () => new Float64Array(C)));
    const linkTotal = graph.links.map((l) => new Float64Array(l.numCells));
    const linkDensity = graph.links.map((l) => new Float64Array(l.numCells));
    const linkLastFlow = graph.links.map((l) => new Float64Array(l.numCells));

    // Precompute intersection lookup index
    const interIndex = new Map(graph.intersections.map((n, idx) => [n.id, idx]));
    const zoneIndex = new Map(graph.zones.map((z, idx) => [z.id, idx]));
    const hubIndex = new Map(graph.hubs.map((h, idx) => [h.id, idx]));

    // Static shortest-path routing (non-compliant) and guided routing
    const staticSplit = computeSplitMap(graph, graph.nextLinksToHub, 99, 1);
    const guidedBaseSplit = computeSplitMap(
      graph,
      graph.nextLinksToHub,
      policyConfig.routeWeight > 0 ? 1.35 * policyConfig.routeWeight : 99,
      policyConfig.routeWeight > 0 ? 3 : 1
    );
    let currentGuidedSplit = guidedBaseSplit;

    const isAdaptive = Boolean(policyConfig.adaptive);
    const replanEverySteps = Math.max(1, Math.round(180 / dtSec));

    let completedCount = 0;
    let totalWalkedPersonM = 0;
    let maxDensity = 0;
    let highDensityPersonSec = 0;
    let highDensityLinkMin = 0;
    let peakQueue = 0;
    let conservationMaxError = 0;

    // Track per-step boarding for mean & p95 egress time
    const boardedByStep = new Float64Array(numSteps);

    const tsMinutes = [];
    const tsCompleted = [];
    const tsActiveRoad = [];
    const tsActiveStation = [];
    const tsMaxDensity = [];
    const tsHubQueues = graph.hubs.map(() => []);
    const frames = [];

    const highThreshold = Math.max(1.0, Number(settings.highDensityThreshold ?? 2.5));

    // Scratch buffers for simultaneous flux application
    const cellFlowScratch = graph.links.map((l) => Array.from({ length: l.numCells + 1 }, () => new Float64Array(C)));
    const nodeInFlowScratch = graph.intersections.map(() => new Float64Array(C));
    const nodeOutFlowScratch = graph.intersections.map(() => new Float64Array(C));
    const hubInScratch = new Float64Array(H);

    function sumArray(arr) {
      let s = 0;
      for (let i = 0; i < arr.length; i += 1) s += arr[i];
      return s;
    }

    function recordTimePoint(minute, simSec) {
      let roadPop = 0;
      let stepMaxRho = 0;
      let highLinks = 0;
      const frameDensity = recordFrames ? graph.links.map((l) => new Float64Array(l.numCells)) : null;
      const frameFlow = recordFrames ? graph.links.map((l) => new Float64Array(l.numCells)) : null;
      const frameSpeed = recordFrames ? graph.links.map((l) => new Float64Array(l.numCells)) : null;

      for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
        const l = graph.links[lIdx];
        let linkMax = 0;
        for (let c = 0; c < l.numCells; c += 1) {
          const occ = linkTotal[lIdx][c];
          roadPop += occ;
          const rho = occ / l.cellAreaM2;
          if (rho > stepMaxRho) stepMaxRho = rho;
          if (rho > linkMax) linkMax = rho;
          if (recordFrames) {
            frameDensity[lIdx][c] = rho;
            frameFlow[lIdx][c] = linkLastFlow[lIdx][c];
            frameSpeed[lIdx][c] = l.closed ? 0 : fundamental.weidmannSpeed(rho, params);
          }
        }
        if (linkMax >= highThreshold) highLinks += 1;
      }
      for (let iIdx = 0; iIdx < graph.intersections.length; iIdx += 1) {
        const occ = sumArray(nodeOcc[iIdx]);
        roadPop += occ;
        const rho = occ / graph.intersections[iIdx].areaM2;
        if (rho > stepMaxRho) stepMaxRho = rho;
      }

      const stationPop = sumArray(hubOcc);
      tsMinutes.push(minute);
      tsCompleted.push(completedCount);
      tsActiveRoad.push(roadPop);
      tsActiveStation.push(stationPop);
      tsMaxDensity.push(stepMaxRho);
      for (let h = 0; h < H; h += 1) tsHubQueues[h].push(hubOcc[h]);

      if (recordFrames) {
        const zoneRemaining = {};
        for (let z = 0; z < graph.zones.length; z += 1) {
          zoneRemaining[graph.zones[z].id] = unreleased[z] + sumArray(zoneQueue[z]);
        }
        const hubNextDepSec = graph.hubs.map((hub) => {
          const rem = hub.headwaySec - (simSec % hub.headwaySec);
          return rem >= hub.headwaySec - 1e-6 ? 0 : rem;
        });
        frames.push({
          minute,
          cellDensity: frameDensity,
          cellFlow: frameFlow,
          cellSpeed: frameSpeed,
          hubOccupancy: Array.from(hubOcc),
          hubNextDepSec,
          zoneRemaining,
          completedCount,
          activeHighLinks: highLinks,
        });
      }
    }

    // Record minute 0
    recordTimePoint(0, 0);

    for (let step = 0; step < numSteps; step += 1) {
      // Release scheduled cohort at start of step
      for (let zIdx = 0; zIdx < graph.zones.length; zIdx += 1) {
        const rel = release[zIdx][step];
        for (let c = 0; c < C; c += 1) {
          const amount = rel[c];
          if (amount > 0) {
            zoneQueue[zIdx][c] += amount;
            unreleased[zIdx] -= amount;
          }
        }
        if (Math.abs(unreleased[zIdx]) < 1e-9) unreleased[zIdx] = 0;
      }

      // Dynamic guidance replanning
      if (isAdaptive && step > 0 && step % replanEverySteps === 0) {
        const dyn = computeDynamicCosts(graph, linkDensity, hubOcc, params, {
          congestionPenalty: policyConfig.congestionPenalty ?? 2.2,
          queueWeight: policyConfig.queueWeight ?? 1.15,
        });
        currentGuidedSplit = computeSplitMap(graph, dyn.dynamicNext, policyConfig.adaptiveBeta ?? 1.8, 3);

        // Compliant passengers still waiting in viewing zones can also re-select better hub
        const shiftRate = (policyConfig.adaptiveHubShift ?? 0.5) * Math.min(1, Math.max(0, Number(settings.modeShiftAcceptance ?? 0.55)));
        if (shiftRate > 0) {
          for (let zIdx = 0; zIdx < graph.zones.length; zIdx += 1) {
            const z = graph.zones[zIdx];
            let compQueueSum = 0;
            for (let h = 0; h < H; h += 1) compQueueSum += zoneQueue[zIdx][H + h];
            if (compQueueSum <= 1) continue;
            const dynHubShares = computeTargetHubShares(graph, dyn.distToHub, 0.85, 1.0)[z.id];
            for (let h = 0; h < H; h += 1) {
              const cur = zoneQueue[zIdx][H + h];
              const target = compQueueSum * (dynHubShares[graph.hubs[h].id] ?? 0);
              zoneQueue[zIdx][H + h] = cur + shiftRate * (target - cur);
            }
          }
        }
      }

      let stepHighLinkFlags = 0;
      for (let sub = 0; sub < substeps; sub += 1) {
        const simSecPrev = step * dtSec + sub * subDt;
        const simSecNext = simSecPrev + subDt;

        // 1. Update cell totals, densities, sending S, receiving R
        const cellS = graph.links.map((l) => new Float64Array(l.numCells));
        const cellR = graph.links.map((l) => new Float64Array(l.numCells));
        for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
          const l = graph.links[lIdx];
          for (let c = 0; c < l.numCells; c += 1) {
            const occ = sumArray(linkOcc[lIdx][c]);
            linkTotal[lIdx][c] = occ;
            const rho = occ / l.cellAreaM2;
            linkDensity[lIdx][c] = rho;
            if (rho > maxDensity) maxDensity = rho;
            if (rho >= highThreshold) {
              highDensityPersonSec += occ * subDt;
              stepHighLinkFlags = 1;
            }
            if (l.closed) {
              cellS[lIdx][c] = 0;
              cellR[lIdx][c] = 0;
            } else {
              const capLeft = Math.max(0, params.rhoMax * l.cellAreaM2 - occ);
              cellS[lIdx][c] = Math.min(occ, l.widthM * fundamental.sendingFlux(rho, params) * subDt);
              cellR[lIdx][c] = Math.min(capLeft, l.widthM * fundamental.receivingFlux(rho, params) * subDt);
            }
          }
        }

        // Intersection effective density & S/R
        const nodeS = new Float64Array(graph.intersections.length);
        const nodeR = new Float64Array(graph.intersections.length);
        for (let iIdx = 0; iIdx < graph.intersections.length; iIdx += 1) {
          const inter = graph.intersections[iIdx];
          const occ = sumArray(nodeOcc[iIdx]);
          const rho = occ / inter.areaM2;
          if (rho > maxDensity) maxDensity = rho;

          // Cross-flow shares approximated by incoming link occupancies at last cell
          const streamShares = [];
          for (const inL of inter.inLinks) {
            if (!inL.closed) streamShares.push(linkTotal[inL.index][inL.numCells - 1] + 0.01);
          }
          const rhoEff = fundamental.effectiveCrossFlowDensity(rho, streamShares, params);
          const openOutWidth = inter.outLinks.reduce((s, l) => s + (l.closed ? 0 : l.widthM), 0);
          const effWidth = Math.max(4, Math.min(openOutWidth || 4, Math.sqrt(inter.areaM2) * 1.35));
          const capLeft = Math.max(0, params.rhoMax * inter.areaM2 - occ);
          nodeS[iIdx] = Math.min(occ, effWidth * fundamental.sendingFlux(rhoEff, params) * subDt);
          nodeR[iIdx] = Math.min(capLeft, effWidth * fundamental.receivingFlux(rhoEff, params) * subDt);

          nodeInFlowScratch[iIdx].fill(0);
          nodeOutFlowScratch[iIdx].fill(0);
        }

        // Hub receiving capacity
        const hubR = new Float64Array(H);
        hubInScratch.fill(0);
        for (let hIdx = 0; hIdx < H; hIdx += 1) {
          const hub = graph.hubs[hIdx];
          const capLeft = Math.max(0, hub.holdCapacity - hubOcc[hIdx]);
          hubR[hIdx] = Math.min(capLeft, hub.gateRate * subDt);
        }

        // Zero link boundary flows
        for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
          for (let k = 0; k <= graph.links[lIdx].numCells; k += 1) cellFlowScratch[lIdx][k].fill(0);
        }

        // 2a. Internal link cell-to-cell flows
        for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
          const l = graph.links[lIdx];
          if (l.closed) continue;
          for (let c = 0; c < l.numCells - 1; c += 1) {
            const occ = linkTotal[lIdx][c];
            if (occ <= EPS) continue;
            const flux = Math.min(cellS[lIdx][c], cellR[lIdx][c + 1]);
            if (flux <= EPS) continue;
            const ratio = flux / occ;
            const dest = cellFlowScratch[lIdx][c + 1];
            const src = linkOcc[lIdx][c];
            for (let k = 0; k < C; k += 1) dest[k] = src[k] * ratio;
          }
        }

        // 2b. Compute desired outflows from Zones and Intersections into link cell 0
        const linkEntryDemand = graph.links.map(() => new Float64Array(C));

        // From zones
        for (let zIdx = 0; zIdx < graph.zones.length; zIdx += 1) {
          const zone = graph.zones[zIdx];
          const q = zoneQueue[zIdx];
          const qTot = sumArray(q);
          if (qTot <= EPS) continue;
          const openOutW = zone.outLinks.reduce((s, l) => s + (l.closed ? 0 : l.widthM), 0);
          if (openOutW <= 0) continue;
          // Zone boundary discharge capacity bounded by open exit widths
          const maxZoneSend = Math.min(qTot, openOutW * fundamental.criticalPoint(params).qMax * subDt);
          const scale = maxZoneSend / qTot;

          const statMap = staticSplit.get(zone.id);
          const guidMap = currentGuidedSplit.get(zone.id);

          for (let k = 0; k < C; k += 1) {
            const amount = q[k] * scale;
            if (amount <= EPS) continue;
            const hIdx = k % H;
            const choices = k < H ? statMap[hIdx] : guidMap[hIdx];
            if (!choices || choices.length === 0) continue;
            for (const ch of choices) {
              linkEntryDemand[ch.linkIndex][k] += amount * ch.weight;
            }
          }
        }

        // From intersections (respecting nodeS)
        for (let iIdx = 0; iIdx < graph.intersections.length; iIdx += 1) {
          const inter = graph.intersections[iIdx];
          const nVec = nodeOcc[iIdx];
          const nTot = sumArray(nVec);
          if (nTot <= EPS || nodeS[iIdx] <= EPS) continue;
          const scale = nodeS[iIdx] / nTot;
          const statMap = staticSplit.get(inter.id);
          const guidMap = currentGuidedSplit.get(inter.id);

          for (let k = 0; k < C; k += 1) {
            const amount = nVec[k] * scale;
            if (amount <= EPS) continue;
            const hIdx = k % H;
            const choices = k < H ? statMap[hIdx] : guidMap[hIdx];
            if (!choices || choices.length === 0) continue;
            for (const ch of choices) {
              linkEntryDemand[ch.linkIndex][k] += amount * ch.weight;
            }
          }
        }

        // Enforce receiving capacity cellR[lIdx][0] at link entrances & propagate back to intersections
        for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
          const l = graph.links[lIdx];
          if (l.closed) continue;
          const dem = linkEntryDemand[lIdx];
          const demTot = sumArray(dem);
          if (demTot <= EPS) continue;
          const accepted = Math.min(demTot, cellR[lIdx][0]);
          const ratio = accepted / demTot;
          const entryFlow = cellFlowScratch[lIdx][0];
          for (let k = 0; k < C; k += 1) entryFlow[k] = dem[k] * ratio;

          const fromInterIdx = interIndex.get(l.from);
          if (fromInterIdx !== undefined) {
            const outAcc = nodeOutFlowScratch[fromInterIdx];
            for (let k = 0; k < C; k += 1) outAcc[k] += entryFlow[k];
          }
        }

        // 2c. Merge into Intersections from incoming links' last cell
        for (let iIdx = 0; iIdx < graph.intersections.length; iIdx += 1) {
          const inter = graph.intersections[iIdx];
          const demands = [];
          let totalDem = 0;
          for (const inLink of inter.inLinks) {
            if (inLink.closed) {
              demands.push(0);
              continue;
            }
            const s = cellS[inLink.index][inLink.numCells - 1];
            demands.push(s);
            totalDem += s;
          }
          if (totalDem <= EPS || nodeR[iIdx] <= EPS) continue;

          // Daganzo proportional merge with width-priority balance
          const scale = totalDem <= nodeR[iIdx] ? 1 : nodeR[iIdx] / totalDem;
          for (let j = 0; j < inter.inLinks.length; j += 1) {
            const lIdx = inter.inLinks[j].index;
            const lastCell = inter.inLinks[j].numCells - 1;
            const occ = linkTotal[lIdx][lastCell];
            if (occ <= EPS || demands[j] <= EPS) continue;
            const flux = demands[j] * scale;
            const ratio = flux / occ;
            const outVec = cellFlowScratch[lIdx][lastCell + 1];
            const srcVec = linkOcc[lIdx][lastCell];
            const inAcc = nodeInFlowScratch[iIdx];
            for (let k = 0; k < C; k += 1) {
              const f = srcVec[k] * ratio;
              outVec[k] = f;
              inAcc[k] += f;
            }
          }
        }

        // 2d. Merge into Hubs from incoming links' last cell
        for (let hIdx = 0; hIdx < H; hIdx += 1) {
          const hub = graph.hubs[hIdx];
          let totalDem = 0;
          const demands = [];
          for (const inLink of hub.inLinks) {
            if (inLink.closed) {
              demands.push(0);
              continue;
            }
            const s = cellS[inLink.index][inLink.numCells - 1];
            demands.push(s);
            totalDem += s;
          }
          if (totalDem <= EPS || hubR[hIdx] <= EPS) continue;
          const scale = totalDem <= hubR[hIdx] ? 1 : hubR[hIdx] / totalDem;
          for (let j = 0; j < hub.inLinks.length; j += 1) {
            const lIdx = hub.inLinks[j].index;
            const lastCell = hub.inLinks[j].numCells - 1;
            const occ = linkTotal[lIdx][lastCell];
            if (occ <= EPS || demands[j] <= EPS) continue;
            const flux = demands[j] * scale;
            const ratio = flux / occ;
            const outVec = cellFlowScratch[lIdx][lastCell + 1];
            const srcVec = linkOcc[lIdx][lastCell];
            for (let k = 0; k < C; k += 1) {
              const f = srcVec[k] * ratio;
              outVec[k] = f;
              hubInScratch[hIdx] += f;
            }
          }
        }

        // 3. Apply all updates simultaneously
        // Zones: subtract actual accepted entry flow from zone links
        for (let zIdx = 0; zIdx < graph.zones.length; zIdx += 1) {
          const zone = graph.zones[zIdx];
          const q = zoneQueue[zIdx];
          for (const outLink of zone.outLinks) {
            if (outLink.closed) continue;
            const f = cellFlowScratch[outLink.index][0];
            for (let k = 0; k < C; k += 1) {
              q[k] = Math.max(0, q[k] - f[k]);
            }
          }
        }

        // Links
        for (let lIdx = 0; lIdx < graph.links.length; lIdx += 1) {
          const l = graph.links[lIdx];
          const flows = cellFlowScratch[lIdx];
          for (let c = 0; c < l.numCells; c += 1) {
            const occVec = linkOcc[lIdx][c];
            const inF = flows[c];
            const outF = flows[c + 1];
            let outSum = 0;
            for (let k = 0; k < C; k += 1) {
              const nextVal = occVec[k] + inF[k] - outF[k];
              occVec[k] = nextVal < EPS ? 0 : nextVal;
              outSum += outF[k];
            }
            totalWalkedPersonM += outSum * l.dx;
            linkLastFlow[lIdx][c] = outSum / (l.widthM * subDt);
          }
        }

        // Intersections
        for (let iIdx = 0; iIdx < graph.intersections.length; iIdx += 1) {
          const occVec = nodeOcc[iIdx];
          const inF = nodeInFlowScratch[iIdx];
          const outF = nodeOutFlowScratch[iIdx];
          for (let k = 0; k < C; k += 1) {
            const nextVal = occVec[k] + inF[k] - outF[k];
            occVec[k] = nextVal < EPS ? 0 : nextVal;
          }
        }

        // Hubs & periodic train/bus boarding
        let currentHubTotal = 0;
        for (let hIdx = 0; hIdx < H; hIdx += 1) {
          const hub = graph.hubs[hIdx];
          hubOcc[hIdx] += hubInScratch[hIdx];
          if (Math.floor(simSecNext / hub.headwaySec) > Math.floor(simSecPrev / hub.headwaySec)) {
            const boarded = Math.min(hubOcc[hIdx], hub.vehicleCapacity);
            if (boarded > EPS) {
              hubOcc[hIdx] -= boarded;
              if (hubOcc[hIdx] < EPS) hubOcc[hIdx] = 0;
              completedCount += boarded;
              boardedByStep[step] += boarded;
            }
          }
          currentHubTotal += hubOcc[hIdx];
        }

        // Track peak queue (zone ready queues + station holding)
        let activeZoneQueue = 0;
        for (let zIdx = 0; zIdx < graph.zones.length; zIdx += 1) activeZoneQueue += sumArray(zoneQueue[zIdx]);
        const curQueue = activeZoneQueue + currentHubTotal;
        if (curQueue > peakQueue) peakQueue = curQueue;
      }

      if (stepHighLinkFlags) {
        highDensityLinkMin += dtSec / 60;
      }

      // Mass conservation check at step end
      let liveMass = completedCount;
      for (let z = 0; z < graph.zones.length; z += 1) liveMass += unreleased[z] + sumArray(zoneQueue[z]);
      for (let l = 0; l < graph.links.length; l += 1) {
        for (let c = 0; c < graph.links[l].numCells; c += 1) liveMass += sumArray(linkOcc[l][c]);
      }
      for (let i = 0; i < graph.intersections.length; i += 1) liveMass += sumArray(nodeOcc[i]);
      liveMass += sumArray(hubOcc);
      const err = Math.abs(liveMass - totalPeople);
      if (err > conservationMaxError) conservationMaxError = err;

      const simSecEnd = (step + 1) * dtSec;
      if (simSecEnd % frameIntervalSec < 1e-6 || step === numSteps - 1) {
        recordTimePoint(simSecEnd / 60, simSecEnd);
      }

      // Early exit if everyone completed (and no unreleased people left)
      if (totalPeople > 0 && completedCount >= totalPeople - 1e-3 && sumArray(unreleased) < 1e-3) {
        // Fill remaining minute points up to current cleanly; stop simulation loop
        break;
      }
    }

    // Aggregate metrics
    const remainingCount = Math.max(0, totalPeople - completedCount);
    const completionRatio = totalPeople > 0 ? completedCount / totalPeople : 1;

    let completionStatus = "completed";
    if (unreachableCount >= totalPeople - 1e-3 && totalPeople > 0) {
      completionStatus = "unreachable";
    } else if (unreachableCount > 0.5) {
      completionStatus = remainingCount > unreachableCount + 1 ? "incomplete" : "partial_unreachable";
    } else if (remainingCount > Math.max(1, totalPeople * 0.002)) {
      completionStatus = "incomplete";
    }

    // Egress time distribution (boarded spectators + censored remaining at horizonMin)
    let sumTimeMin = 0;
    let p95Min = horizonMin;
    const target95 = totalPeople * 0.95;
    const completionTarget = Math.max(0, totalPeople - Math.min(0.5, totalPeople * 1e-3));
    let cumBoarded = 0;
    let found95 = false;
    let foundAll = false;
    let lastBoardStep = 0;

    for (let s = 0; s < numSteps; s += 1) {
      const b = boardedByStep[s];
      if (b > 1e-6) {
        const tMin = ((s + 1) * dtSec) / 60;
        sumTimeMin += b * tMin;
        cumBoarded += b;
        if (!foundAll) {
          lastBoardStep = s + 1;
          if (cumBoarded >= completionTarget) foundAll = true;
        }
        if (!found95 && cumBoarded >= target95) {
          p95Min = tMin;
          found95 = true;
        }
      }
    }
    if (remainingCount > 0) {
      sumTimeMin += remainingCount * horizonMin;
      if (!found95) p95Min = horizonMin;
    }

    const completionMin = completionStatus === "completed" ? (lastBoardStep * dtSec) / 60 : horizonMin;
    const meanMin = totalPeople > 0 ? sumTimeMin / totalPeople : 0;
    const guidanceWaitMin = totalPeople > 0 ? (guidanceWaitPersonSec / 60) / totalPeople : 0;
    const avgWalkM = completedCount > 0 ? totalWalkedPersonM / Math.max(1, completedCount) : 0;

    return {
      policyId: policyConfig.id ?? "custom",
      policyLabel: policyConfig.label ?? "カスタム",
      metrics: {
        completionMin,
        meanMin,
        p95Min,
        maxDensity,
        highDensityMin: highDensityLinkMin,
        highDensityPersonMin: highDensityPersonSec / 60,
        peakQueue,
        avgWalkM,
        extraWalkM: 0,
        guidanceWaitMin,
        completedCount,
        totalPeople,
        remainingCount,
        unreachableCount,
        completionRatio,
        completionStatus,
        conservationMaxError,
      },
      timeSeries: {
        minutes: tsMinutes,
        completed: tsCompleted,
        activeRoad: tsActiveRoad,
        activeStation: tsActiveStation,
        maxDensity: tsMaxDensity,
        hubQueues: tsHubQueues,
      },
      frames,
      graph,
    };
  }

  return {
    mulberry32,
    simulate,
    buildNaturalSchedule,
  };
})();

if (typeof module === "object" && module.exports) module.exports = crowdCtmModel;
else ((globalThis.Kakudo ??= {}).crowd ??= {}).ctm = crowdCtmModel;
