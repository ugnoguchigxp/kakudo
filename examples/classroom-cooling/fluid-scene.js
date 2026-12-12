(() => {
  "use strict";

  const palette = ["#174781", "#3389c4", "#7ad4df", "#e9ed9d", "#f2ae59", "#c75046", "#802d4a"];

  function raster(data) {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    const channels = palette.map((color) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)));
    const [low, high] = data.color_range_c.map((value) => value * 10);
    const ramp = Array.from({ length: high - low + 1 }, (_, index) => {
      const point = index * (channels.length - 1) / (high - low);
      const left = Math.min(channels.length - 2, Math.floor(point));
      return channels[left].map((value, i) => Math.round(value + (point - left) * (channels[left + 1][i] - value)));
    });
    let image;
    let priorFrame;
    let priorSlice;
    return {
      canvas,
      update(frame, slice) {
        if (frame === priorFrame && slice === priorSlice) return false;
        const [width, height] = data.slices[slice].shape;
        if (!image || width !== image.width || height !== image.height) {
          canvas.width = width;
          canvas.height = height;
          image = context.createImageData(width, height);
        }
        const values = frame[`${slice}_c10`];
        for (let row = 0; row < height; row += 1) {
          const displayRow = slice === "vertical" ? height - 1 - row : row;
          for (let column = 0; column < width; column += 1) {
            const index = Math.max(0, Math.min(high - low, values[row * width + column] - low));
            const offset = (displayRow * width + column) * 4;
            image.data.set(ramp[index], offset);
            image.data[offset + 3] = 255;
          }
        }
        context.putImageData(image, 0, 0);
        priorFrame = frame;
        priorSlice = slice;
        return true;
      },
    };
  }

  function flowGeometry(THREE, scene) {
    const paths = new THREE.LineSegments(new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.56, depthWrite: false }));
    const limit = 400;
    const trailPositions = new Float32Array(limit * 6);
    const trailColors = new Float32Array(limit * 6);
    const dotPositions = new Float32Array(limit * 3);
    const dotColors = new Float32Array(limit * 3);
    const trailBuffer = new THREE.BufferGeometry();
    const dotBuffer = new THREE.BufferGeometry();
    trailBuffer.setAttribute("position", new THREE.BufferAttribute(trailPositions, 3));
    trailBuffer.setAttribute("color", new THREE.BufferAttribute(trailColors, 3));
    dotBuffer.setAttribute("position", new THREE.BufferAttribute(dotPositions, 3));
    dotBuffer.setAttribute("color", new THREE.BufferAttribute(dotColors, 3));
    const trails = new THREE.LineSegments(trailBuffer,
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.94, depthWrite: false }));
    const dots = new THREE.Points(dotBuffer,
      new THREE.PointsMaterial({ vertexColors: true, size: 2.8, sizeAttenuation: false, transparent: true, depthWrite: false }));
    trails.frustumCulled = false;
    dots.frustumCulled = false;
    paths.renderOrder = 2;
    trails.renderOrder = 3;
    dots.renderOrder = 4;
    const group = new THREE.Group();
    group.add(paths, trails, dots);
    scene.add(group);
    let lines = [];
    let start = 0;

    function pointAt(positions, step, buffer, offset) {
      const index = Math.floor(step) * 3;
      const mix = step - Math.floor(step);
      for (let c = 0; c < 3; c += 1) {
        buffer[offset + c] = positions[index + c] * (1 - mix) + positions[index + c + 3] * mix;
      }
    }

    return {
      group,
      update(curves) {
        lines = curves;
        start = performance.now();
        const positions = [];
        const colors = [];
        const color = new THREE.Color();
        for (const { positions: trace, speeds, supply } of curves) {
          for (let step = 0; step < speeds.length; step += 1) {
            positions.push(...trace.slice(step * 3, step * 3 + 6));
            const strength = Math.min(1, speeds[step] / 0.5);
            color.setRGB(0.10 + strength * 0.29, (supply ? 0.58 : 0.36) + strength * 0.36,
              (supply ? 0.63 : 0.40) + strength * 0.33);
            colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
          }
        }
        const buffer = new THREE.BufferGeometry();
        buffer.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        buffer.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
        paths.geometry.dispose();
        paths.geometry = buffer;
      },
      animate(now) {
        let count = 0;
        // Each segment was integrated over the same duration in the selected velocity field.
        const elapsed = (now - start) / (1000 * ClassroomFlow.stepSeconds);
        for (const [index, line] of lines.entries()) {
          const duration = line.speeds.length;
          const particles = line.supply ? 4 : 1;
          for (let copy = 0; copy < particles; copy += 1) {
            const position = (Math.max(0, elapsed) + duration * (copy + (index * 0.618 % 1)) / particles) % duration;
            const strength = Math.min(1, line.speeds[Math.floor(position)] / 0.38);
            const tint = [0.065 + 0.55 * strength, 0.16 + 0.84 * strength, 0.20 + 0.80 * strength];
            pointAt(line.positions, position, dotPositions, count * 3);
            pointAt(line.positions, Math.max(0, position - 2.1), trailPositions, count * 6);
            pointAt(line.positions, position, trailPositions, count * 6 + 3);
            dotColors.set(tint, count * 3);
            trailColors.set(tint, count * 6);
            trailColors.set(tint, count * 6 + 3);
            count += 1;
          }
        }
        trailBuffer.setDrawRange(0, 2 * count);
        dotBuffer.setDrawRange(0, count);
        trailBuffer.attributes.position.needsUpdate = true;
        trailBuffer.attributes.color.needsUpdate = true;
        dotBuffer.attributes.position.needsUpdate = true;
        dotBuffer.attributes.color.needsUpdate = true;
      },
    };
  }

  function createThree(stage, textureRaster, data, sample, events) {
    const THREE = globalThis.ShippingThree;
    if (!THREE?.Points) return null;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("webgl2", { antialias: true, alpha: true });
    if (!context) return null;
    const renderer = new THREE.WebGLRenderer({ canvas, context });
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    canvas.dataset.fluidRenderer = "three";
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "計算した風の軌跡と温度分布を表示した教室");
    const { width, height, depth } = data.room_m;
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-6, 6, 4, -4, 0.1, 80);
    camera.position.set(width + 7, height + 9, depth + 10);
    const controls = new THREE.OrbitControls(camera, canvas);
    controls.target.set(width / 2, 1.25, depth / 2);
    controls.enablePan = false;
    controls.minPolarAngle = 0.15;
    controls.maxPolarAngle = Math.PI / 2 - 0.08;
    controls.minZoom = 0.78;
    controls.maxZoom = 2.6;
    controls.update();

    const unit = new THREE.BoxGeometry(1, 1, 1);
    const edges = new THREE.EdgesGeometry(unit);
    const border = new THREE.LineBasicMaterial({ color: "#6b8a96", transparent: true, opacity: 0.8 });
    const material = (color) => new THREE.MeshBasicMaterial({ color });
    function box(size, position, finish, outlined = false) {
      const object = new THREE.Mesh(unit, finish);
      object.scale.set(...size);
      object.position.set(...position);
      if (outlined) object.add(new THREE.LineSegments(edges, border));
      scene.add(object);
      return object;
    }
    box([width, 0.10, depth], [width / 2, -0.061, depth / 2], material("#253a48"), true);
    const boundary = new THREE.LineSegments(edges, border);
    boundary.scale.set(width, height, depth);
    boundary.position.set(width / 2, height / 2, depth / 2);
    scene.add(boundary);
    const glass = data.window_m;
    box([0.025, glass.y[1] - glass.y[0], glass.z[1] - glass.z[0]],
      [-0.014, (glass.y[0] + glass.y[1]) / 2, (glass.z[0] + glass.z[1]) / 2],
      new THREE.MeshBasicMaterial({ color: "#9ebecf", transparent: true, opacity: 0.15, depthWrite: false }), true);

    const ventPosition = (vent) => [(vent.x[0] + vent.x[1]) / 2, (vent.y[0] + vent.y[1]) / 2, 0.02];
    function ventBox(vent, finish) {
      return box([vent.x[1] - vent.x[0], vent.y[1] - vent.y[0], 0.12], ventPosition(vent), finish, true);
    }
    const outlet = ventBox(data.supply_m, material("#547982"));
    ventBox(data.return_m, material("#687684"));

    const texture = new THREE.CanvasTexture(textureRaster.canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = texture.magFilter = THREE.NearestFilter;
    texture.generateMipmaps = false;
    const heat = new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide, toneMapped: false,
      depthWrite: false, transparent: true, opacity: 0.63 });
    const horizontal = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), heat);
    horizontal.position.set(width / 2, data.slices.horizontal.origin_m[1], depth / 2);
    horizontal.rotation.x = -Math.PI / 2;
    const vertical = new THREE.Mesh(new THREE.PlaneGeometry(depth, height), heat);
    vertical.position.set(data.slices.vertical.origin_m[0], height / 2, depth / 2);
    vertical.rotation.y = -Math.PI / 2;
    horizontal.renderOrder = vertical.renderOrder = 1;
    scene.add(horizontal, vertical);
    const airflow = flowGeometry(THREE, scene);

    const seatColor = material("#9eafb0");
    const selectedColor = material("#fff4bf");
    const hotColor = material("#f6ad68");
    const markers = data.seats.map(({ position_m: [x, y, z] }, index) => {
      const mesh = box([0.21, 0.06, 0.21], [x, y + 0.034, z], seatColor, true);
      mesh.renderOrder = 2;
      mesh.userData.seat = index;
      return mesh;
    });

    const labels = [
      ["窓側", [-0.33, 0.10, depth * 0.65]],
      ["吹出口", [ventPosition(data.supply_m)[0] + 0.8, ventPosition(data.supply_m)[1] - 0.03, 0]],
      ["吸込口", [ventPosition(data.return_m)[0] - 1.12, ventPosition(data.return_m)[1] + 0.24, 0]],
    ].map(([label, position]) => {
      const element = document.createElement("span");
      element.className = "fluid-axis-label";
      element.textContent = label;
      element.setAttribute("aria-hidden", "true");
      return { element, position: new THREE.Vector3(...position) };
    });
    const projected = new THREE.Vector3();
    let active = true;
    let frame;
    let currentSlice;
    let showingFlow = true;

    function draw(now = performance.now(), projectLabels = false) {
      if (!active || !frame) return;
      if (showingFlow) airflow.animate(now);
      renderer.render(scene, camera);
      if (!projectLabels) return;
      for (const { element, position } of labels) {
        projected.copy(position).project(camera);
        element.hidden = Math.abs(projected.x) > 0.91 || Math.abs(projected.y) > 0.92;
        element.style.left = `${(projected.x + 1) * 50}%`;
        element.style.top = `${(1 - projected.y) * 50}%`;
      }
    }

    function resize() {
      const { clientWidth: w, clientHeight: h } = stage;
      if (!active || !w || !h) return;
      const aspect = w / h;
      camera.top = Math.max(4.35, 5.9 / aspect);
      camera.bottom = -camera.top;
      camera.left = -camera.top * aspect;
      camera.right = -camera.left;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      draw(performance.now(), true);
    }

    const picker = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let pressed;
    canvas.addEventListener("pointerdown", (event) => { pressed = [event.clientX, event.clientY]; });
    canvas.addEventListener("pointerup", (event) => {
      const origin = pressed;
      pressed = undefined;
      if (!origin || currentSlice !== "horizontal" || Math.hypot(event.clientX - origin[0], event.clientY - origin[1]) > 5) return;
      const rect = canvas.getBoundingClientRect();
      pointer.set(2 * (event.clientX - rect.left) / rect.width - 1, 1 - 2 * (event.clientY - rect.top) / rect.height);
      picker.setFromCamera(pointer, camera);
      const hit = picker.intersectObjects(markers, false)[0];
      if (hit) events.pickSeat(hit.object.userData.seat);
    });
    const observer = new ResizeObserver(resize);
    canvas.addEventListener("webglcontextlost", () => {
      active = false;
      observer.disconnect();
      controls.dispose();
      canvas.hidden = true;
      for (const { element } of labels) element.remove();
      events.lost();
    }, { once: true });
    stage.append(canvas, ...labels.map(({ element }) => element));
    controls.addEventListener("change", () => {
      events.camera({ position: camera.position.toArray(), quaternion: camera.quaternion.toArray(), zoom: camera.zoom });
      draw(performance.now(), true);
    });
    observer.observe(stage);

    return {
      setCamera(pose) {
        camera.position.fromArray(pose.position);
        camera.quaternion.fromArray(pose.quaternion);
        camera.zoom = pose.zoom;
        camera.updateProjectionMatrix();
        draw(performance.now(), true);
      },
      update(nextFrame, slice, layer, selectedSeat, power) {
        const nextFlow = layer !== "temperature";
        if (nextFlow && (frame !== nextFrame || !showingFlow)) {
          const curves = ClassroomFlow.traces(data, sample, nextFrame.velocity, power > 0);
          airflow.update(curves);
          stage.dataset.streamlines = curves.length;
          stage.dataset.supplyLines = curves.filter((curve) => curve.supply).length;
        }
        frame = nextFrame;
        currentSlice = slice;
        showingFlow = nextFlow;
        airflow.group.visible = nextFlow;
        outlet.material.color.set(power > 0 ? "#73d5d8" : "#547982");
        horizontal.visible = layer !== "flow" && slice === "horizontal";
        vertical.visible = layer !== "flow" && slice === "vertical";
        heat.opacity = layer === "temperature" ? 0.96 : 0.58;
        if (layer !== "flow" && textureRaster.update(frame, slice)) texture.needsUpdate = true;
        for (const [index, marker] of markers.entries()) {
          marker.visible = slice === "horizontal";
          marker.material = index === selectedSeat ? selectedColor : frame.seats_c[index] > data.threshold_c ? hotColor : seatColor;
        }
        draw(performance.now(), true);
      },
      animate: (now) => { if (showingFlow) draw(now); },
    };
  }

  function createFlat(stage, textureRaster, data, sample) {
    const canvas = stage.querySelector("canvas[data-fluid-flat]");
    const ctx = canvas.getContext("2d");
    let pending;
    function draw() {
      if (canvas.hidden || !pending || !stage.clientWidth || !stage.clientHeight) return;
      const { frame, slice, layer, selectedSeat } = pending;
      const width = stage.clientWidth, height = stage.clientHeight;
      const ratio = Math.min(devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const section = data.slices[slice];
      const [cols, rows] = section.shape;
      const scale = Math.min((width - 22) / cols, (height - 30) / rows);
      const left = (width - cols * scale) / 2;
      const top = (height - rows * scale) / 2;
      ctx.fillStyle = "#dbe6e7";
      ctx.fillRect(left, top, cols * scale, rows * scale);
      if (layer !== "flow") {
        textureRaster.update(frame, slice);
        ctx.imageSmoothingEnabled = false;
        ctx.globalAlpha = layer === "temperature" ? 1 : 0.62;
        ctx.drawImage(textureRaster.canvas, left, top, scale * cols, scale * rows);
        ctx.globalAlpha = 1;
      }
      if (layer !== "temperature") {
        const vector = [0, 0, 0];
        const horizontal = slice === "horizontal";
        ctx.lineWidth = 1.35;
        ctx.strokeStyle = "#082e3b";
        ctx.beginPath();
        for (let row = 1; row < rows; row += 3) {
          for (let column = 1; column < cols; column += 3) {
            const point = section.origin_m.slice();
            point[section.u_axis] += column * section.spacing_m;
            point[section.v_axis] += row * section.spacing_m;
            sample(frame.velocity, point, vector);
            const u = vector[section.u_axis];
            const v = vector[section.v_axis] * (horizontal ? 1 : -1);
            const speed = Math.hypot(u, v);
            if (speed < 0.012) continue;
            const length = Math.min(scale * 2.5, 4 + 19 * Math.sqrt(speed));
            const dx = u * length / speed, dy = v * length / speed;
            const x = left + (column + 0.5) * scale, y = top + (horizontal ? row + 0.5 : rows - row - 0.5) * scale;
            ctx.moveTo(x - dx / 2, y - dy / 2);
            ctx.lineTo(x + dx / 2, y + dy / 2);
            ctx.lineTo(x + dx * 0.15 - dy * 0.23, y + dy * 0.15 + dx * 0.23);
            ctx.moveTo(x + dx / 2, y + dy / 2);
            ctx.lineTo(x + dx * 0.15 + dy * 0.23, y + dy * 0.15 - dx * 0.23);
          }
        }
        ctx.stroke();
      }
      if (slice === "horizontal") {
        const [x, , z] = data.seats[selectedSeat].position_m;
        const factor = scale / section.spacing_m;
        ctx.beginPath();
        ctx.arc(left + x * factor, top + z * factor, 3.8, 0, 2 * Math.PI);
        ctx.fillStyle = "#fff4bf";
        ctx.fill();
        ctx.strokeStyle = "#082e3b";
        ctx.stroke();
      }
    }
    new ResizeObserver(draw).observe(stage);
    return (frame, slice, layer, selectedSeat) => {
      pending = { frame, slice, layer, selectedSeat };
      draw();
    };
  }

  function create(stage, data, sample, events) {
    const textureRaster = raster(data);
    const drawFlat = createFlat(stage, textureRaster, data, sample);
    let three;
    let last;
    function fallback() {
      three = null;
      stage.dataset.renderer = "flat";
      stage.querySelector("canvas[data-fluid-flat]").hidden = false;
      if (last) drawFlat(...last);
      events.fallback();
    }
    try { three = createThree(stage, textureRaster, data, sample, { ...events, lost: fallback }); } catch { /* Use 2D arrows. */ }
    if (three) stage.dataset.renderer = "three";
    else fallback();
    return {
      update(...state) {
        last = state;
        if (three) three.update(...state);
        else drawFlat(...state);
      },
      setCamera: (pose) => three?.setCamera(pose),
      animate: (now) => three?.animate(now),
    };
  }

  globalThis.ClassroomFluidScene = { create, palette };
})();
