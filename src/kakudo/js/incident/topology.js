(() => {
  "use strict";

  const nodeKinds = [
    "Site", "Region", "Availability Zone", "Physical Host", "VM", "OS", "Container", "Process", "Worker",
    "Batch Job", "API Service", "Load Balancer", "VPN Gateway", "Router", "Firewall", "DNS",
    "Authentication Service", "Certificate", "Storage", "Database", "Database Table", "Message Queue",
    "External API", "External System", "Business Transaction",
  ];
  const edgeKinds = [
    "runs_on", "depends_on", "connects_to", "routes_through", "authenticates_via", "reads_from", "writes_to",
    "shares_resource", "triggers", "precedes", "replicates_to", "failover_to",
  ];
  const healthStates = ["healthy", "degraded", "down", "unknown"];
  const unique = (values) => [...new Set(values)];
  const own = (object, key) => Object.hasOwn(object, key);

  function requireThat(condition, message) {
    if (!condition) throw new Error(message);
  }

  function identifier(value) {
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,129}$/.test(value);
  }

  function connect(raw) {
    requireThat(raw && Array.isArray(raw.nodes) && Array.isArray(raw.edges) && raw.nodes.length, "構成に nodes と edges が必要です。");
    const nodes = new Map();
    for (const row of raw.nodes) {
      requireThat(row && identifier(row.id) && !nodes.has(row.id) && nodeKinds.includes(row.kind), "ノードIDの重複、または種別の指定を確認してください。");
      requireThat(row.health == null || healthStates.includes(row.health), "ノードの正常性を確認してください。");
      nodes.set(row.id, { ...row, name: row.name ?? row.id, health: row.health ?? "unknown" });
    }
    for (const { siteId } of nodes.values()) {
      requireThat(siteId == null || nodes.get(siteId)?.kind === "Site", "ノードの siteId は Site を参照してください。");
    }
    const upstream = new Map([...nodes.keys()].map((id) => [id, []]));
    const failovers = new Map([...nodes.keys()].map((id) => [id, []]));
    const edges = raw.edges.map((row) => {
      requireThat(row && edgeKinds.includes(row.kind) && nodes.has(row.from) && nodes.has(row.to) && row.from !== row.to,
        "依存関係の種別と接続先を確認してください。");
      const { from, to, kind, alternativeGroup, availability, readiness } = row;
      return { from, to, kind, alternativeGroup, availability, readiness, confirmed: row.confirmed !== false, required: row.required !== false };
    });
    for (const edge of edges) {
      const { from, to, kind } = edge;
      if (kind === "failover_to") {
        failovers.get(from).push(edge);
      } else if (edge.required && kind !== "replicates_to") {
        const reversed = kind === "triggers" || kind === "precedes";
        upstream.get(reversed ? to : from).push({ ...edge, provider: reversed ? from : to });
      }
    }

    const closures = new Map();
    function dependencies(id) {
      if (!closures.has(id)) {
        const seen = new Set([id]);
        const stack = [id];
        while (stack.length) {
          for (const { provider } of upstream.get(stack.pop()) ?? []) {
            if (seen.has(provider)) continue;
            seen.add(provider);
            stack.push(provider);
          }
        }
        closures.set(id, seen);
      }
      return closures.get(id);
    }

    const siteOf = (id) => nodes.get(id)?.kind === "Site" ? id : nodes.get(id)?.siteId;
    const sitesInGraph = [...nodes.values()].filter(({ kind }) => kind === "Site").map(({ id }) => id);
    function failoverRpo(from, to, healthy, maxRpoMinutes) {
      const selected = failovers.get(from)?.find((edge) => {
        const gate = edge.readiness;
        return edge.confirmed && edge.to === to && healthy.has(to) && gate?.reachable === true &&
          gate.capacityVerified === true && gate.dataReady === true && Number.isFinite(gate.rpoMinutes) &&
          gate.rpoMinutes >= 0 && Number.isFinite(maxRpoMinutes) && gate.rpoMinutes <= maxRpoMinutes;
      });
      return selected?.readiness.rpoMinutes ?? null;
    }
    const readyFailover = (...args) => failoverRpo(...args) !== null;

    function impact(faults, { healthy = new Set(), switches = new Map() } = {}) {
      // A scope propagates through shared nodes until it reaches identifiable site workloads.
      const scopes = new Map();
      function mark(id, sites) {
        if (!nodes.has(id) || (sites?.length === 0) || scopes.get(id) === null) return false;
        if (sites == null) {
          scopes.set(id, null);
          return true;
        }
        const prior = scopes.get(id) ?? new Set();
        const length = prior.size;
        sites.forEach((site) => prior.add(site));
        scopes.set(id, prior);
        return length !== prior.size;
      }
      for (const item of faults) mark(typeof item === "string" ? item : item.id, item.sites);

      const scopesFor = (provider, site) => {
        const actual = switches.get(provider) ?? provider;
        const scope = scopes.get(actual);
        if (scope === undefined || (site && scope && !scope.has(site))) return [];
        return site ? [site] : scope === null ? null : [...scope];
      };
      let changed = true;
      while (changed) {
        changed = false;
        for (const [id, requirements] of upstream) {
          const site = siteOf(id);
          const alternatives = new Map();
          for (const edge of requirements) {
            if (!edge.confirmed) continue;
            if (!edge.alternativeGroup) {
              changed = mark(id, scopesFor(edge.provider, site)) || changed;
              continue;
            }
            if (!alternatives.has(edge.alternativeGroup)) alternatives.set(edge.alternativeGroup, []);
            alternatives.get(edge.alternativeGroup).push(edge);
          }
          for (const edgesInGroup of alternatives.values()) {
            const failed = edgesInGroup.map(({ provider }) => scopesFor(provider, site));
            if (!failed.some((scope) => scope === null || scope.length)) continue;
            const affected = failed.includes(null) ? (sitesInGraph.length ? sitesInGraph : [null]) : unique(failed.flat());
            const unusableSites = [];
            for (const affectedSite of affected) {
              // An unverified standby cannot clear the impact of a failed path.
              const usable = edgesInGroup.some(({ provider, availability }) =>
                availability === "verified" && healthy.has(switches.get(provider) ?? provider) &&
                scopesFor(provider, affectedSite)?.length === 0);
              if (!usable) unusableSites.push(affectedSite);
            }
            const scope = failed.includes(null) && unusableSites.length === affected.length ? null : unusableSites;
            changed = mark(id, scope) || changed;
          }
        }
      }
      const ids = [...scopes.keys()].sort();
      const byKind = (kind) => ids.filter((id) => nodes.get(id).kind === kind);
      const sites = unique(ids.flatMap((id) => {
        const site = siteOf(id);
        return site ? [site] : [...(scopes.get(id) ?? [])];
      })).sort();
      return {
        nodes: ids, sites, apis: byKind("API Service"), jobs: byKind("Batch Job"),
        functions: byKind("Business Transaction"), integrations: ids.filter((id) => nodes.get(id).integration === true),
        scopes: Object.fromEntries(ids.map((id) => [id, scopes.get(id) === null ? null : [...scopes.get(id)].sort()])),
      };
    }

    function commonDependencies(ids) {
      if (!ids.length) return [];
      return [...dependencies(ids[0])].filter((candidate) => ids.every((id) => id !== candidate && dependencies(id).has(candidate))).sort();
    }

    return { nodes, edges, dependencies, impact, commonDependencies, readyFailover, failoverRpo, siteOf,
      complete: raw.complete === true && edges.every(({ confirmed }) => confirmed) };
  }

  const api = { connect, nodeKinds, edgeKinds, healthStates, requireThat, unique, identifier, own };
  if (typeof module === "object") module.exports = api;
  else ((globalThis.Kakudo ??= {}).incident ??= {}).topology = api;
})();
