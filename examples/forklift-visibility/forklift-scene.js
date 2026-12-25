(() => {
  "use strict";
  const { observeResize } = globalThis.KakudoChart;
  const { toWorld } = globalThis.Kakudo.visibility.geometry;
  const { CELL, floorGrid, snapToCell } = globalThis.Kakudo.visibility.sight;
  const { REAR_AXLE, STEER_WHEEL, loadBoxes, vehicleParts } = globalThis.Kakudo.visibility.vehicle;
  const modelParts = globalThis.ForkliftModelParts;
  const { STATES, paintFloor } = globalThis.ForkliftFloorMap;
  // モデルを読めないときに描く箱の、実在の製品に似せないための色。
  const COLORS = {
    ground: "#d5dcd9", goods: "#c3ccc8", beam: "#7f8f8a", body: "#2f8877", mast: "#33454b", forks: "#33454b", steer: "#1f2c30", load: "#c69d63", edge: "#5d6d68",
  };
  const LOOK_DOWN = -.16;

  // 3Dの描画。WebGL 2 が使えなければ null を返す。寸法と場所は、すべて計算の側から受け取る。
  function create(host, { onPlace, onLost }) {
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
    canvas.setAttribute("aria-label", "棚、フォークリフト、歩行者の立体図。判定は右の欄に文字で出ます。");
    const label = document.createElement("span");
    label.className = "person-label";
    label.setAttribute("aria-hidden", "true");
    host.append(canvas, label);

    const world = new THREE.Scene();
    world.background = new THREE.Color("#e8eeeb");
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(-14, 30, 9);
    world.add(new THREE.AmbientLight(0xffffff, 2), sun);
    const camera = new THREE.PerspectiveCamera(50, 1, .05, 500);
    const controls = new THREE.OrbitControls(camera, canvas);
    controls.maxPolarAngle = Math.PI / 2 - .05;

    const cube = new THREE.BoxGeometry(1, 1, 1);
    const cubeEdges = new THREE.EdgesGeometry(cube);
    const materials = Object.fromEntries(Object.entries(COLORS).map(([name, color]) => [name, new THREE.MeshLambertMaterial({ color })]));
    const states = Object.fromEntries(Object.entries(STATES).map(([name, { color }]) => [name, new THREE.MeshLambertMaterial({ color })]));
    const edge = new THREE.LineBasicMaterial({ color: COLORS.edge });
    const floorImage = document.createElement("canvas");
    const pointer = new THREE.Vector2();
    const raycaster = new THREE.Raycaster();
    const projected = new THREE.Vector3();
    const listeners = new AbortController();
    const look = { yaw: 0, pitch: LOOK_DOWN };
    let stage = new THREE.Group();
    let floor = null;
    let solids = [];
    let vehicle = null;
    let person = null;
    let site = null;
    let settings = null;
    let models = null;
    let instances = [];
    let view = "driver";
    let last = null;
    let press = null;
    let active = true;

    function addBox(parent, material, { min, max }, [x, y, z] = [0, 0, 0]) {
      const mesh = new THREE.Mesh(cube, material);
      mesh.scale.set(max.x - min.x, max.y - min.y, max.z - min.z);
      mesh.position.set((min.x + max.x) / 2 - x, (min.y + max.y) / 2 - y, (min.z + max.z) / 2 - z);
      parent.add(mesh);
      return mesh;
    }

    // 部品の名前と向きは GLB のモデルと同じ。原点は車体の中央の床、+zが正面。後輪だけは自分の軸で回す。
    function buildBoxVehicle(parts) {
      const model = new THREE.Group();
      for (const { name, box } of parts) addBox(model, materials[name], box).name = name;
      const steer = new THREE.Group();
      steer.name = "steer";
      steer.position.z = REAR_AXLE;
      addBox(steer, materials.steer, STEER_WHEEL, [0, 0, REAR_AXLE]);
      model.add(steer);
      return { model, steer };
    }

    function load(nextSite, vehicleSettings) {
      site = nextSite;
      settings = vehicleSettings;
      build();
      last = null;
      resetCamera();
    }

    // モデルを読めていればモデルを、まだなら計算の箱を置く。形と材質は使い回し、置き場所だけを作り直す。
    function build() {
      world.remove(stage);
      for (const mesh of instances) mesh.dispose();
      instances = [];
      floor?.geometry.dispose();
      floor?.material.map.dispose();
      floor?.material.dispose();
      stage = new THREE.Group();
      world.add(stage);
      addBox(stage, materials.ground, { min: { x: -site.width / 2, y: -.1, z: -site.length / 2 }, max: { x: site.width / 2, y: -.01, z: site.length / 2 } });
      const grid = floorGrid(site);
      const [width, length] = [grid.columns * CELL, grid.rows * CELL];
      floorImage.width = grid.columns;
      floorImage.height = grid.rows;
      const texture = new THREE.CanvasTexture(floorImage);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.magFilter = THREE.NearestFilter;
      texture.minFilter = THREE.NearestFilter;
      texture.generateMipmaps = false;
      floor = new THREE.Mesh(new THREE.PlaneGeometry(width, length), new THREE.MeshBasicMaterial({ map: texture }));
      // 絵の上端（最初の行）が、zの小さい側になる。
      floor.rotation.x = -Math.PI / 2;
      floor.position.set((width - site.width) / 2, 0, (length - site.length) / 2);
      stage.add(floor);
      // 棚の箱は、モデルを描くときも、床を押したときの当たり判定に使う。
      const boxes = new THREE.Group();
      boxes.visible = !models;
      stage.add(boxes);
      solids = [];
      for (const { loads, beams, posts } of site.racks) {
        for (const item of loads.flatMap(loadBoxes)) {
          const mesh = addBox(boxes, materials.goods, item);
          const outline = new THREE.LineSegments(cubeEdges, edge);
          outline.scale.copy(mesh.scale);
          outline.position.copy(mesh.position);
          boxes.add(outline);
          solids.push(mesh);
        }
        for (const item of [...beams, ...posts]) solids.push(addBox(boxes, materials.beam, item));
      }
      if (models) {
        instances = modelParts.buildRacks(THREE, models, site.racks);
        stage.add(...instances);
      }
      vehicle = models ? modelParts.buildForklift(models, settings) : buildBoxVehicle(vehicleParts(settings));
      person = new THREE.Group();
      person.name = "person";
      addBox(person, states.visible, { min: { x: -.2, y: 0, z: -.13 }, max: { x: .2, y: 1.38, z: .13 } });
      addBox(person, states.visible, { min: { x: -.11, y: 1.42, z: -.11 }, max: { x: .11, y: 1.66, z: .11 } });
      stage.add(vehicle.model, person);
    }

    // 読み終わるまでは箱で動かし、読めたら今の場面のまま差し替える。読めなければ箱のまま続ける。
    async function loadModels() {
      if (!modelParts || !globalThis.ForkliftModels) return;
      let read;
      try {
        read = await modelParts.read(THREE, globalThis.ForkliftModels);
      } catch (error) {
        console.warn("3Dモデルを読めないため、箱で描きます。", error);
        return;
      }
      if (!active) {
        modelParts.dispose(read);
        return;
      }
      models = read;
      if (!site) return;
      const shown = last;
      build();
      last = null;
      if (shown) draw(shown);
    }

    function resetCamera() {
      controls.enabled = view === "top";
      // 運転席ではすぐ前の部品まで描き、遠くから見るときは奥行きの精度を優先する。
      camera.near = view === "top" ? 2 : .05;
      if (view !== "top" || !site) return;
      camera.fov = 12;
      const half = Math.tan(camera.fov * Math.PI / 360);
      const distance = Math.max((site.length + 1.5) / camera.aspect, site.width + 1.5) / 2 / half + 5;
      controls.minDistance = distance * .2;
      controls.maxDistance = distance * 1.3;
      controls.target.set(0, 0, 0);
      // 平面図と同じ向き。右が+z、上が+x。
      camera.position.set(-distance * .001, distance, 0);
      camera.updateProjectionMatrix();
      controls.update();
    }

    function setView(name) {
      view = name;
      look.yaw = 0;
      look.pitch = LOOK_DOWN;
      resetCamera();
      render();
    }

    // 運転席と、追いかける視点では、車に合わせてカメラを動かす。
    function followVehicle() {
      if (view === "top" || !last) return;
      const { pose, eye } = last;
      if (view === "driver") {
        const at = toWorld(pose, eye);
        const heading = pose.heading + look.yaw;
        camera.fov = 72;
        camera.position.set(at.x, at.y, at.z);
        camera.lookAt(at.x + Math.sin(heading) * Math.cos(look.pitch), at.y + Math.sin(look.pitch), at.z + Math.cos(heading) * Math.cos(look.pitch));
      } else {
        const from = toWorld(pose, { x: 0, y: 8, z: -7.5 });
        const to = toWorld(pose, { x: 0, y: 0, z: 2.5 });
        camera.fov = 50;
        camera.position.set(from.x, from.y, from.z);
        camera.lookAt(to.x, to.y, to.z);
      }
      camera.updateProjectionMatrix();
    }

    function facePerson() {
      if (!last) return;
      const at = toWorld(last.pose, last.eye);
      const [x, z] = [last.person.x - at.x, last.person.z - at.z];
      look.yaw = Math.atan2(x, z) - last.pose.heading;
      look.pitch = Math.max(-1.2, Math.atan2(.9 - at.y, Math.hypot(x, z)));
      render();
    }

    function draw(next) {
      const floorChanged = next.floor !== last?.floor;
      last = next;
      const { pose, seen } = next;
      vehicle.model.position.set(pose.x, 0, pose.z);
      vehicle.model.rotation.y = pose.heading;
      vehicle.steer.rotation.y = pose.steer;
      person.position.set(next.person.x, 0, next.person.z);
      for (const part of person.children) part.material = states[seen.state];
      if (floorChanged) {
        paintFloor(floorImage, next.floor);
        floor.material.map.needsUpdate = true;
      }
      label.textContent = "歩行者：" + STATES[seen.state].text;
      label.style.background = STATES[seen.state].color;
      render();
    }

    function render() {
      if (!active || !last || !host.clientWidth || !host.clientHeight) return;
      followVehicle();
      renderer.render(world, camera);
      // 運転席からの絵には、見えない人の場所を出さない。
      projected.set(last.person.x, 2.1, last.person.z).project(camera);
      label.hidden = view === "driver" || projected.z > 1 || Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1;
      const inset = label.offsetWidth / 2 + 4;
      label.style.left = Math.min(host.clientWidth - inset, Math.max(inset, (projected.x + 1) / 2 * host.clientWidth)) + "px";
      label.style.top = Math.max(14, (1 - projected.y) / 2 * host.clientHeight) + "px";
    }

    function resize() {
      const { clientWidth: width, clientHeight: height } = host;
      if (!active || !width || !height) return;
      const changed = Math.abs(camera.aspect - width / height) > .01;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      if (changed) resetCamera();
      render();
    }

    // 床だけを今のカメラで描いて、色を読み戻す。判定と同じ升に貼れているかを確かめるために使う。
    function colorAt(place) {
      const hidden = [...stage.children.filter(child => child !== floor && child.visible)];
      for (const child of hidden) child.visible = false;
      renderer.render(world, camera);
      const point = projected.set(place.x, 0, place.z).project(camera);
      const pixel = new Uint8Array(4);
      const inside = Math.abs(point.x) < 1 && Math.abs(point.y) < 1 && point.z < 1;
      if (inside) {
        context.readPixels(Math.floor((point.x + 1) / 2 * canvas.width), Math.floor((point.y + 1) / 2 * canvas.height),
          1, 1, context.RGBA, context.UNSIGNED_BYTE, pixel);
      }
      for (const child of hidden) child.visible = true;
      render();
      return inside ? Array.from(pixel.slice(0, 3)) : null;
    }

    // 2点を結ぶ線を、今描いている棚か車が遮るか。絵と計算が合っているかを確かめるために使う。
    function hides(from, to) {
      world.updateMatrixWorld();
      const start = new THREE.Vector3(from.x, from.y, from.z);
      const direction = new THREE.Vector3(to.x, to.y, to.z).sub(start);
      const sight = new THREE.Raycaster(start, direction.clone().normalize(), 0, direction.length() - 1e-6);
      // 箱の輪郭線には、近くを通るだけで当たる幅が初めから付いている。
      sight.params.Line.threshold = 0;
      return sight.intersectObjects(stage.children.filter(child => child.visible && child !== floor && child !== person), true).length > 0;
    }

    function dispose() {
      if (!active) return;
      active = false;
      listeners.abort();
      observer.disconnect();
      controls.dispose();
      cube.dispose();
      cubeEdges.dispose();
      edge.dispose();
      floor?.geometry.dispose();
      floor?.material.map.dispose();
      floor?.material.dispose();
      for (const material of [...Object.values(materials), ...Object.values(states)]) material.dispose();
      for (const mesh of instances) mesh.dispose();
      if (models) modelParts.dispose(models);
      renderer.dispose();
      context.getExtension("WEBGL_lose_context")?.loseContext();
      canvas.remove();
      label.remove();
    }

    const observer = observeResize(resize);
    observer.observe(host);
    controls.addEventListener("change", render);
    const { signal } = listeners;
    canvas.addEventListener("webglcontextlost", () => { dispose(); onLost(); }, { signal });
    canvas.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      press = { x: event.clientX, y: event.clientY, yaw: look.yaw, pitch: look.pitch, moved: false };
      canvas.setPointerCapture(event.pointerId);
    }, { signal });
    canvas.addEventListener("pointermove", event => {
      if (!press) return;
      const [x, y] = [event.clientX - press.x, event.clientY - press.y];
      if (Math.hypot(x, y) > 5) press.moved = true;
      if (view !== "driver" || !press.moved) return;
      look.yaw = press.yaw + x * .005;
      look.pitch = Math.min(.6, Math.max(-1.2, press.pitch + y * .005));
      render();
    }, { signal });
    canvas.addEventListener("pointercancel", () => { press = null; }, { signal });
    canvas.addEventListener("pointerup", event => {
      const moved = press?.moved ?? true;
      press = null;
      if (moved) return;
      const rect = canvas.getBoundingClientRect();
      pointer.set((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2);
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects([floor, ...solids], false)[0];
      const place = hit?.object === floor ? snapToCell(site, hit.point) : null;
      if (place) onPlace(place);
    }, { signal });
    resize();
    void loadModels();

    return { load, draw, setView, facePerson, colorAt, hides, dispose, get drawsModels() { return !!models; } };
  }

  globalThis.ForkliftScene = { create };
})();
