(() => {
  "use strict";

  const inset = 16;
  const pinSeparation = 34;

  function project(latitude, longitude, width, height) {
    return {
      x: inset + (longitude + 180) / 360 * (width - 2 * inset),
      y: inset + (90 - latitude) / 180 * (height - 2 * inset),
    };
  }

  function clusterSites(sites, width, height) {
    const groups = sites.filter((site) => site.location).map((site) => ({
      ...project(site.location.latitude, site.location.longitude, width, height),
      sites: [site],
    }));
    for (let index = 0; index < groups.length;) {
      const group = groups[index];
      const neighbor = groups.findIndex((other, otherIndex) => otherIndex > index &&
        Math.hypot(group.x - other.x, group.y - other.y) < pinSeparation);
      if (neighbor < 0) {
        index++;
        continue;
      }
      const other = groups[neighbor];
      const total = group.sites.length + other.sites.length;
      group.x = (group.x * group.sites.length + other.x * other.sites.length) / total;
      group.y = (group.y * group.sites.length + other.y * other.sites.length) / total;
      group.sites.push(...other.sites);
      groups.splice(neighbor, 1);
      // Moving a center can bring the newly combined pin close to an earlier group.
      index = 0;
    }
    return groups;
  }

  function drawGeography(canvas, width, height) {
    const scale = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    const point = (latitude, longitude) => project(latitude, longitude, width, height);
    const line = (from, to) => {
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
    };

    ctx.strokeStyle = "#d9e6f0";
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    for (let longitude = -150; longitude <= 150; longitude += 30) line(point(90, longitude), point(-90, longitude));
    for (let latitude = -60; latitude <= 60; latitude += 30) line(point(latitude, -180), point(latitude, 180));
    ctx.stroke();

    ctx.fillStyle = "#c5d7e5";
    ctx.strokeStyle = "#f4f9fc";
    ctx.lineWidth = 0.65;
    for (const polygon of BatchWorldGeography) {
      ctx.beginPath();
      for (const ring of polygon) {
        const start = point(ring[0][1], ring[0][0]);
        ctx.moveTo(start.x, start.y);
        for (let index = 1; index < ring.length; index++) {
          const [longitude, latitude] = ring[index];
          const next = point(latitude, longitude);
          ctx.lineTo(next.x, next.y);
        }
        ctx.closePath();
      }
      ctx.fill("evenodd");
      ctx.stroke();
    }
  }

  function create({ viewport, canvas, selection, selectionLabel, pins, cluster, clusterChoices, close }, onSelect) {
    let sites = [], selectedId = null, reference = 0, openKey = null;
    let drawnSites, drawnWidth = 0, drawnHeight = 0;
    let markers = new Map();

    const cityLabel = (site) => site.name + " " + BatchCharts.offsetLabel(reference, site.timeZone);

    function updateSelection() {
      for (const [key, { button, group }] of markers) {
        const active = group.sites.some(({ id }) => id === selectedId);
        button.dataset.selected = String(active);
        if (group.sites.length === 1) {
          const label = cityLabel(group.sites[0]);
          button.setAttribute("aria-pressed", String(active));
          button.setAttribute("aria-label", label);
          button.title = label;
        } else {
          const names = group.sites.map(({ name }) => name).join("、");
          button.setAttribute("aria-expanded", String(openKey === key));
          button.setAttribute("aria-label", group.sites.length + "拠点 " + names);
          button.title = names;
        }
      }
      cluster.hidden = !openKey;
      const site = sites.find(({ id, location }) => id === selectedId && location);
      selection.hidden = !site || !drawnWidth;
      if (selection.hidden) return;
      const { x, y } = project(site.location.latitude, site.location.longitude, drawnWidth, drawnHeight);
      selection.style.left = x / drawnWidth * 100 + "%";
      selection.style.top = y / drawnHeight * 100 + "%";
      selection.dataset.edge = x < 65 ? "left" : x > drawnWidth - 65 ? "right" : "center";
      selection.dataset.edgeY = y < 34 ? "top" : "default";
      selectionLabel.textContent = site.name;
    }

    function closeCluster(restoreFocus = true) {
      const trigger = markers.get(openKey)?.button;
      openKey = null;
      clusterChoices.replaceChildren();
      updateSelection();
      if (restoreFocus) trigger?.focus();
    }

    function showCluster(key) {
      if (openKey === key) {
        closeCluster();
        return;
      }
      openKey = key;
      const { group } = markers.get(key);
      const buttons = group.sites.map((site) => {
        const choice = document.createElement("button");
        choice.type = "button";
        choice.className = "demo-button";
        choice.textContent = cityLabel(site);
        choice.setAttribute("aria-pressed", String(site.id === selectedId));
        choice.addEventListener("click", () => {
          const trigger = markers.get(key)?.button;
          closeCluster(false);
          onSelect(site.id);
          trigger?.focus({ preventScroll: true });
        });
        return choice;
      });
      clusterChoices.replaceChildren(...buttons);
      updateSelection();
      (buttons.find((button) => button.getAttribute("aria-pressed") === "true") ?? buttons[0]).focus();
    }

    function draw() {
      const width = viewport.clientWidth, height = viewport.clientHeight;
      if (width <= 2 * inset || height <= 2 * inset) return;
      if (drawnSites === sites && drawnWidth === width && drawnHeight === height) return;
      const focusedSite = document.activeElement?.dataset?.mapSites?.split(" ")[0];
      drawnSites = sites;
      drawnWidth = width;
      drawnHeight = height;
      drawGeography(canvas, width, height);
      markers = new Map();
      for (const group of clusterSites(sites, width, height)) {
        const key = group.sites.map(({ id }) => id).join(" ");
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.mapSites = key;
        button.style.left = group.x / width * 100 + "%";
        button.style.top = group.y / height * 100 + "%";
        if (group.sites.length > 1) {
          button.className = "cluster-pin";
          button.textContent = group.sites.length;
          button.setAttribute("aria-controls", cluster.id);
          button.addEventListener("click", () => showCluster(key));
        } else {
          button.addEventListener("click", () => {
            closeCluster(false);
            onSelect(group.sites[0].id);
          });
        }
        markers.set(key, { button, group });
      }
      openKey = null;
      clusterChoices.replaceChildren();
      pins.replaceChildren(...[...markers.values()].map(({ button }) => button));
      updateSelection();
      if (focusedSite) {
        const replacement = [...markers.values()].find(({ group }) => group.sites.some(({ id }) => id === focusedSite));
        replacement?.button.focus({ preventScroll: true });
      }
    }

    close.addEventListener("click", () => closeCluster());
    for (const surface of [cluster, pins]) {
      surface.addEventListener("keydown", (event) => {
        if (openKey && event.key === "Escape") {
          event.preventDefault();
          closeCluster();
        }
      });
    }
    globalThis.KakudoChart.observeResize(draw).observe(viewport);

    return {
      render(nextSites, siteId, time) {
        sites = nextSites;
        selectedId = siteId;
        reference = time;
        draw();
        updateSelection();
        if (openKey) {
          const { group } = markers.get(openKey);
          for (const [index, site] of group.sites.entries()) {
            const choice = clusterChoices.children[index];
            choice.textContent = cityLabel(site);
            choice.setAttribute("aria-pressed", String(site.id === selectedId));
          }
        }
      },
    };
  }

  if (typeof module === "object" && module.exports) module.exports = { project, clusterSites };
  else globalThis.BatchSiteMap = { create };
})();
