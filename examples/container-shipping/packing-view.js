const shippingPackingView = (() => {
  "use strict";

  function create(host, onUnavailable, showDimensions = false) {
    if (typeof ShippingThree === "undefined") return null;
    const THREE = ShippingThree;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("webgl2", { antialias: true, alpha: false });
    if (!context) return null;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, context });
    } catch {
      return null;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    canvas.setAttribute("aria-hidden", "true");
    host.append(canvas);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#f2f7f6");
    const camera = new THREE.OrthographicCamera();
    camera.near = 0;
    const controls = new THREE.OrbitControls(camera, canvas);
    controls.enablePan = false;
    controls.minPolarAngle = 0.08;
    controls.maxPolarAngle = Math.PI / 2;
    controls.minZoom = 0.65;
    controls.maxZoom = 5;

    const cube = new THREE.BoxGeometry(1, 1, 1);
    const edges = new THREE.EdgesGeometry(cube);
    const floor = new THREE.Mesh(cube, new THREE.MeshBasicMaterial({ color: 0xdce9e4 }));
    const frame = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0x527376, transparent: true, opacity: 0.56 }));
    const doorOutline = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, -0.5), new THREE.Vector3(0, 1, -0.5),
      new THREE.Vector3(0, 1, 0.5), new THREE.Vector3(0, 0, 0.5),
    ]);
    const door = new THREE.LineLoop(doorOutline, new THREE.LineBasicMaterial({ color: 0x08786a }));
    const cargo = new THREE.Group();
    const guides = showDimensions ? [0x245f9a, 0xa04e26, 0x08786a].map((color) => {
      const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
      const line = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color, depthTest: false }));
      line.renderOrder = 1;
      scene.add(line);
      return geometry;
    }) : [];
    const keyLight = new THREE.DirectionalLight(0xfff7ed, 2.1);
    keyLight.position.set(-3, 8, 6);
    scene.add(floor, cargo, new THREE.AmbientLight(0xffffff, 1.65), keyLight);
    if (!showDimensions) scene.add(frame, door);

    const materials = new Map();
    const selectedMaterial = new THREE.MeshLambertMaterial({ color: 0xe8a04f });
    const cargoOutline = new THREE.LineBasicMaterial({ color: 0x284e52, transparent: true, opacity: 0.56 });
    const viewport = new THREE.Vector2();
    const pointer = new THREE.Vector2();
    const raycaster = new THREE.Raycaster();
    const diagonalView = new THREE.Vector3(0.65, 0.82, 1.35).normalize();
    const vertical = new THREE.Vector3(0, 1, 0);
    let container = null;
    let onSelect = null;
    let selected = null;
    let press = null;
    let focus = null;
    let layerLimit = Infinity;
    let gearVisible = true;

    function cargoMaterial({ tone, kind }) {
      const key = kind === "cap" ? `cap ${tone}` : tone;
      if (!materials.has(key)) materials.set(key, new THREE.MeshLambertMaterial(kind === "cap"
        ? { color: tone, transparent: true, opacity: 0.2, depthWrite: false } : { color: tone }));
      return materials.get(key);
    }

    function draw() {
      const { clientWidth: width, clientHeight: height } = host;
      if (!container || !width || !height || context.isContextLost()) return;
      if (renderer.getSize(viewport).x !== width || viewport.y !== height) renderer.setSize(width, height, false);

      // Fit the container in both screen axes at the current orbit angle.
      camera.updateMatrixWorld();
      const axes = camera.matrixWorld.elements;
      const { length, width: span, height: rise } = focus ?? container;
      const horizontal = Math.abs(axes[0]) * length + Math.abs(axes[1]) * rise + Math.abs(axes[2]) * span;
      const vertical = Math.abs(axes[4]) * length + Math.abs(axes[5]) * rise + Math.abs(axes[6]) * span;
      const aspect = width / height;
      const halfHeight = Math.max(vertical, horizontal / aspect) * 0.56;
      camera.left = -halfHeight * aspect;
      camera.right = halfHeight * aspect;
      camera.top = halfHeight;
      camera.bottom = -halfHeight;
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
    }

    function select(mesh) {
      const item = mesh?.userData;
      for (const candidate of cargo.children) {
        if (candidate.userData === selected) candidate.material = cargoMaterial(candidate.userData);
        if (candidate.userData === item) candidate.material = selectedMaterial;
      }
      selected = item;
      onSelect(item);
    }

    controls.addEventListener("change", draw);
    const resizeObserver = globalThis.KakudoChart.observeResize(draw);
    resizeObserver.observe(host);
    canvas.addEventListener("webglcontextlost", () => {
      resizeObserver.disconnect();
      controls.dispose();
      onUnavailable();
    }, { once: true });
    canvas.addEventListener("pointerdown", (event) => {
      press = event.isPrimary && event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
    });
    canvas.addEventListener("pointermove", (event) => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) press = null;
    });
    canvas.addEventListener("pointercancel", () => { press = null; });
    canvas.addEventListener("pointerup", (event) => {
      if (!press || !event.isPrimary || event.button !== 0) return;
      press = null;
      if (showDimensions) return;
      const rect = canvas.getBoundingClientRect();
      pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2);
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(cargo.children.filter((box) => box.visible), false);
      select((hits.find(({ object }) => object.userData.kind !== "cap") ?? hits[0])?.object);
      draw();
    });

    function scenePoint({ x, y, z }) {
      return new THREE.Vector3(x / 1000 - container.length / 2, z / 1000, y / 1000 - container.width / 2);
    }

    function strapSegment(item, from, to, width, depth) {
      const start = scenePoint(from);
      const end = scenePoint(to);
      const vector = end.clone().sub(start);
      const strap = new THREE.Mesh(cube, cargoMaterial(item));
      strap.position.copy(start).lerp(end, 0.5);
      strap.scale.set(width, vector.length(), depth);
      strap.quaternion.setFromUnitVectors(vertical, vector.normalize());
      strap.userData = item;
      cargo.add(strap);
    }

    function addBelt(item) {
      if (!item.points) {
        strapSegment(item, item.anchor, item.lug, 0.012, 0.006);
        strapSegment(item, item.corner, item.lug, 0.01, 0.005);
        return;
      }
      const width = item.widthMm / 1000;
      for (let index = 1; index < item.points.length; index += 1) {
        strapSegment(item, item.points[index - 1], item.points[index], width, 0.004);
      }
      for (const anchor of [item.anchor, item.farAnchor]) {
        const fitting = new THREE.Mesh(cube, cargoMaterial(item));
        fitting.position.copy(scenePoint(anchor));
        fitting.scale.set(width * 1.35, 0.018, 0.04);
        fitting.userData = item;
        cargo.add(fitting);
      }
    }

    function addBox({ x, y, z, length, width, height }, item, outline) {
      const box = new THREE.Mesh(cube, cargoMaterial(item));
      box.scale.set(length / 1000, height / 1000, width / 1000);
      box.position.copy(scenePoint({ x: x + length / 2, y: y + width / 2, z: z + height / 2 }));
      box.userData = item;
      if (outline) box.add(new THREE.LineSegments(edges, cargoOutline));
      cargo.add(box);
    }

    function load(type, placements, onPick) {
      const length = type.length / 1000;
      const width = type.width / 1000;
      const height = type.height / 1000;
      const diagonal = Math.hypot(length, width, height);
      container = { length, width, height };
      onSelect = onPick;
      selected = null;
      focus = null;
      layerLimit = Infinity;
      gearVisible = true;
      cargo.clear();
      const floorThickness = Math.min(0.04, height / 40);
      floor.scale.set(length, floorThickness, width);
      floor.position.y = -floorThickness / 2;
      frame.scale.set(length, height, width);
      frame.position.y = height / 2;
      door.scale.set(1, type.doorHeight / 1000, type.doorWidth / 1000);
      door.position.x = length / 2;
      if (showDimensions) {
        const corner = new THREE.Vector3(length / 2, 0, width / 2);
        const ends = [
          new THREE.Vector3(-length / 2, 0, width / 2),
          new THREE.Vector3(length / 2, 0, -width / 2),
          new THREE.Vector3(length / 2, height, width / 2),
        ];
        guides.forEach((geometry, index) => {
          geometry.setFromPoints([corner, ends[index]]);
          geometry.computeBoundingSphere();
        });
      }
      for (const item of placements) {
        if (item.kind === "belt") {
          addBelt(item);
          continue;
        }
        addBox(item, item, !item.gear || item.kind === "kit" || item.kind === "cap");
        for (const post of item.posts ?? []) addBox(post, item, false);
      }
      camera.far = diagonal * 3;
      camera.zoom = 1;
      controls.target.set(0, height / 2, 0);
      camera.position.copy(controls.target).addScaledVector(diagonalView, diagonal);
      controls.update();
      controls.saveState();
      onSelect();
      draw();
    }

    function updateVisibility() {
      let selectedVisible = false;
      for (const box of cargo.children) {
        const item = box.userData;
        box.visible = item.layer <= layerLimit && (gearVisible || !item.gear) && (!focus || item.unit === focus.unit);
        if (item === selected && box.visible) selectedVisible = true;
      }
      if (selected && !selectedVisible) select(null);
    }

    function filter(maxLayer, showGear) {
      layerLimit = maxLayer;
      gearVisible = showGear;
      updateVisibility();
      draw();
    }

    function focusEquipment(name) {
      const device = cargo.children.find(({ userData }) => userData.name === name && userData.gear);
      if (!device) return;
      const { unit } = device.userData;
      const base = cargo.children.find(({ userData }) => userData.unit === unit && userData.kind === "kit")
        ?? cargo.children.find(({ userData }) => userData.number === unit);
      if (!base) return;
      const footprint = base.userData;
      const anchor = device.userData.anchor ?? { x: footprint.x + footprint.length, y: footprint.y + footprint.width };
      const height = footprint.top ? footprint.top / 1000 : cargo.children.reduce((highest, { userData }) =>
        userData.part && userData.unit === unit ? Math.max(highest, (userData.z + userData.height) / 1000) : highest, 0);
      focus = { unit, length: footprint.length / 1000 + 0.18, width: footprint.width / 1000 + 0.18, height };
      updateVisibility();
      select(device);
      const fromX = anchor.x < footprint.x + footprint.length / 2 ? -1 : 1;
      const fromY = anchor.y < footprint.y + footprint.width / 2 ? -1 : 1;
      const view = new THREE.Vector3(fromX * 0.75, 0.72, fromY * 1.3).normalize();
      controls.target.set(base.position.x, height / 2, base.position.z);
      camera.position.copy(controls.target).addScaledVector(view, Math.hypot(container.length, container.width, container.height));
      camera.zoom = 1;
      controls.update();
      draw();
    }

    function resetView() {
      focus = null;
      updateVisibility();
      controls.reset();
      draw();
    }

    return { load, filter, focusEquipment, resetView };
  }

  return { create };
})();
