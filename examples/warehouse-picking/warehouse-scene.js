(() => {
  "use strict";
  const { observeResize } = globalThis.KakudoChart;
  // 見た目のための仮定の寸法（m）。計算では大きさを使わない。
  const ROBOT = { width: .8, length: 1, height: .3 };
  const SHELF = { width: 1.2, top: 2, bottom: .4 };
  // 2D と同じ色合い。明るい黄色は混雑だけに使う。
  const COLORS = {
    floor: "#1c3d42", aisle: "#31565b", home: "#28494e", shelf: "#577a75", carried: "#3f8a72", leg: "#41625f",
    robot: "#b4c8c7", pick: "#3f8f78", replenish: "#94724a", congested: "#f7cf4d",
  };
  const VIEWS = { top: [0, 1, .02], diagonal: [.22, .62, .78] };

  // 倉庫の3D。WebGL 2 が使えなければ null を返す。場所はすべて場面（sceneAt）から受け取る。
  function create(host, { onSelect, onLost }) {
    const THREE = globalThis.ShippingThree;
    if (!THREE?.PerspectiveCamera) return null;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("webgl2", { antialias: true });
    if (!context) return null;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, context });
    } catch {
      return null;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "通路、棚、ロボット、作業台の立体図。棚一覧から作業履歴を確認できます。");
    const labels = document.createElement("div");
    labels.className = "scene-labels";
    labels.setAttribute("aria-hidden", "true");
    host.append(canvas, labels);

    const world = new THREE.Scene();
    world.background = new THREE.Color("#142f33");
    const light = new THREE.DirectionalLight(0xffffff, 1.7);
    light.position.set(-12, 30, 18);
    world.add(new THREE.AmbientLight(0xffffff, 1.9), light);
    const camera = new THREE.PerspectiveCamera(38, 1, .5, 400);
    const controls = new THREE.OrbitControls(camera, canvas);
    controls.maxPolarAngle = Math.PI / 2 - .06;
    controls.minDistance = 6;

    const cube = new THREE.BoxGeometry(1, 1, 1);
    const cubeEdges = new THREE.EdgesGeometry(cube);
    const materials = Object.fromEntries(Object.entries(COLORS).map(([name, color]) => [name, new THREE.MeshLambertMaterial({ color })]));
    const outline = new THREE.LineBasicMaterial({ color: "#d1f69f" });
    const pointer = new THREE.Vector2();
    const raycaster = new THREE.Raycaster();
    const projected = new THREE.Vector3();
    const listeners = new AbortController();
    let stage = new THREE.Group();
    let robots = new Map();
    let shelves = new Map();
    let stations = [];
    let size = { x: 1, z: 1 };
    let preset = "diagonal";
    let press = null;
    let active = true;

    function box(parent, material, [width, height, length], [x, y, z]) {
      const mesh = new THREE.Mesh(cube, material);
      mesh.scale.set(width, height, length);
      mesh.position.set(x, y, z);
      parent.add(mesh);
      return mesh;
    }

    function group(name, parent = stage) {
      const part = new THREE.Group();
      part.name = name;
      parent.add(part);
      return part;
    }

    function textLabel(className) {
      const element = document.createElement("span");
      element.className = className;
      labels.append(element);
      return element;
    }

    function load(scenario, replay) {
      world.remove(stage);
      labels.replaceChildren();
      stage = new THREE.Group();
      world.add(stage);
      const places = Object.values(replay.places);
      const extent = axis => Math.max(...places.map(place => place[axis])) - Math.min(...places.map(place => place[axis]));
      size = { x: extent("x") + 13, z: extent("z") + 9 };
      box(stage, materials.floor, [size.x, .1, size.z], [0, -.06, 0]);
      for (const { from, to } of replay.aisles) {
        const [a, b] = [replay.places[from], replay.places[to]];
        const lane = box(stage, materials.aisle, [1.4, .02, Math.hypot(b.x - a.x, b.z - a.z) + 1.4], [(a.x + b.x) / 2, 0, (a.z + b.z) / 2]);
        lane.rotation.y = Math.atan2(b.x - a.x, b.z - a.z);
      }
      shelves = new Map(replay.shelves.map(({ id, home }) => {
        box(stage, materials.home, [1.7, .02, 1.7], [home.x, .005, home.z]);
        const pod = group("pod");
        const body = box(pod, materials.shelf, [SHELF.width, SHELF.top - SHELF.bottom, SHELF.width], [0, (SHELF.top + SHELF.bottom) / 2, 0]);
        body.userData.shelfId = id;
        const foot = SHELF.width / 2 - .05;
        for (const [x, z] of [[-foot, -foot], [-foot, foot], [foot, -foot], [foot, foot]]) {
          box(pod, materials.leg, [.08, SHELF.bottom, .08], [x, SHELF.bottom / 2, z]);
        }
        const frame = new THREE.LineSegments(cubeEdges, outline);
        frame.scale.set(SHELF.width + .12, SHELF.top - SHELF.bottom + .12, SHELF.width + .12);
        frame.position.copy(body.position);
        pod.add(frame);
        return [id, { pod, body, frame }];
      }));
      robots = new Map(replay.robots.map(({ id }) => {
        const robot = group("robot");
        return [id, { robot, body: box(robot, materials.robot, [ROBOT.width, ROBOT.height, ROBOT.length], [0, ROBOT.height / 2, 0]) }];
      }));
      stations = [["pick", "ピック台"], ["replenish", "補充台"]].map(([name, title]) => {
        const { junction, work, node } = replay.stations[name];
        const station = group("station");
        const side = Math.sign(work.x - junction.x);
        station.position.set(work.x + side * 1.9, 0, work.z);
        box(station, materials[name], [1.2, .9, 3], [0, .45, 0]);
        return { node, title, station, element: textLabel("scene-label") };
      });
      setView(preset);
    }

    // 向きを保ったまま、床の全体が画面に収まる位置へカメラを動かす。
    function setView(name) {
      preset = name;
      const direction = new THREE.Vector3(...VIEWS[name]).normalize();
      const corners = [-1, 1].flatMap(x => [-1, 1].flatMap(z => [0, SHELF.top].map(y => [x * size.x / 2, y, z * size.z / 2])));
      const target = new THREE.Vector3();
      let distance = size.x;
      for (let step = 0; step < 8; step += 1) {
        camera.position.copy(target).addScaledVector(direction, distance);
        camera.lookAt(target);
        camera.updateMatrixWorld();
        const points = corners.map(corner => projected.set(...corner).project(camera).toArray());
        const range = axis => [Math.min(...points.map(point => point[axis])), Math.max(...points.map(point => point[axis]))];
        const [[left, right], [bottom, top]] = [range(0), range(1)];
        const halfHeight = distance * Math.tan(camera.fov * Math.PI / 360);
        const axes = camera.matrixWorld.elements;
        const [shiftX, shiftY] = [(left + right) / 2 * halfHeight * camera.aspect, (bottom + top) / 2 * halfHeight];
        target.x += axes[0] * shiftX + axes[4] * shiftY;
        target.y += axes[1] * shiftX + axes[5] * shiftY;
        target.z += axes[2] * shiftX + axes[6] * shiftY;
        distance *= Math.max(right - left, top - bottom) / 2 / .97;
      }
      controls.maxDistance = distance * 1.6;
      controls.target.copy(target);
      camera.position.copy(target).addScaledVector(direction, distance);
      controls.update();
      render();
    }

    function draw({ scene, congested, selectedShelf }) {
      for (const { id, x, z, heading } of scene.robots) {
        const { robot, body } = robots.get(id);
        robot.position.set(x, 0, z);
        robot.rotation.y = heading;
        body.material = congested.has(id) ? materials.congested : materials.robot;
      }
      for (const { id, x, z, robotId } of scene.shelves) {
        const { pod, body, frame } = shelves.get(id);
        pod.position.set(x, 0, z);
        body.material = congested.has(robotId) ? materials.congested : robotId ? materials.carried : materials.shelf;
        frame.visible = id === selectedShelf;
      }
      for (const station of stations) {
        const queued = scene.robots.filter(({ state, node }) => state === "queue" && node === station.node);
        station.element.textContent = station.title + (queued.length ? " · 待ち" + queued.length : "");
        station.element.classList.toggle("congested", queued.some(({ id }) => congested.has(id)));
      }
      render();
    }

    function render() {
      if (!active || !host.clientWidth || !host.clientHeight) return;
      renderer.render(world, camera);
      for (const { station, element } of stations) {
        projected.set(station.position.x, 2.4, station.position.z).project(camera);
        element.hidden = projected.z > 1 || Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1;
        const inset = element.offsetWidth / 2 + 4;
        element.style.left = Math.min(host.clientWidth - inset, Math.max(inset, (projected.x + 1) / 2 * host.clientWidth)) + "px";
        element.style.top = (1 - projected.y) / 2 * host.clientHeight + "px";
      }
    }

    function resize() {
      const { clientWidth: width, clientHeight: height } = host;
      if (!active || !width || !height) return;
      const changed = Math.abs(camera.aspect - width / height) > .01;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      if (changed) setView(preset);
      else render();
    }

    // 描いた物の位置（m）。2D と同じかを確かめるために使う。
    function positions() {
      const read = (entries, part) => Object.fromEntries(Array.from(entries, ([id, item]) => [id, { x: item[part].position.x, z: item[part].position.z }]));
      return { robots: read(robots, "robot"), shelves: read(shelves, "pod") };
    }

    function dispose() {
      if (!active) return;
      active = false;
      listeners.abort();
      observer.disconnect();
      controls.dispose();
      cube.dispose();
      cubeEdges.dispose();
      outline.dispose();
      for (const material of Object.values(materials)) material.dispose();
      renderer.dispose();
      context.getExtension("WEBGL_lose_context")?.loseContext();
      canvas.remove();
      labels.remove();
    }

    const observer = observeResize(resize);
    observer.observe(host);
    controls.addEventListener("change", render);
    const { signal } = listeners;
    canvas.addEventListener("webglcontextlost", () => { dispose(); onLost(); }, { signal });
    canvas.addEventListener("pointerdown", event => { press = event.button === 0 ? { x: event.clientX, y: event.clientY } : null; }, { signal });
    canvas.addEventListener("pointerup", event => {
      if (!press || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) return;
      const rect = canvas.getBoundingClientRect();
      pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2);
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects(Array.from(shelves.values(), ({ body }) => body), false)[0];
      if (hit) onSelect(hit.object.userData.shelfId);
    }, { signal });
    resize();

    return { load, draw, positions, setView, dispose };
  }

  globalThis.WarehousePickingScene = { create };
})();
