(() => {
  "use strict";
  const { FORK_RAISE, carriedLoad } = globalThis.Kakudo.visibility.vehicle;
  // 置くときに名前で探す部品。
  const PARTS = {
    forklift: ["forks", "inner", "load", "steer"],
    pallet: ["pallet", "pallet-shape", "goods", "goods-shape"],
    rack: ["frame", "frame-shape", "beam", "beam-shape"],
  };

  // base64 の GLB を読む。形と材質は、置き直すたびに使い回す。
  async function read(THREE, files) {
    const [forklift, pallet, rack] = await Promise.all(Object.entries(PARTS).map(async ([name, parts]) => {
      const bytes = Uint8Array.from(atob(files[name].base64), letter => letter.charCodeAt(0));
      const { scene } = await new THREE.GLTFLoader().parseAsync(bytes.buffer, "");
      const missing = parts.filter(part => !scene.getObjectByName(part));
      if (missing.length) throw new Error(name + "のモデルに部品がありません: " + missing.join(", "));
      scene.updateMatrixWorld(true);
      return scene;
    }));
    return { forklift, pallet, rack };
  }

  function dispose(models) {
    for (const model of Object.values(models)) {
      model.traverse(({ geometry, material }) => {
        geometry?.dispose();
        if (!material) return;
        for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
        material.dispose();
      });
    }
  }

  // モデルの1つの部品を、たくさんの場所に置く。形は「<名前>-shape」の節にあり、自分の位置と倍率を持つ。
  function repeated(THREE, model, name, places) {
    const node = model.getObjectByName(name);
    const mesh = model.getObjectByName(name + "-shape");
    const own = node.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
    const all = new THREE.InstancedMesh(mesh.geometry, mesh.material, places.length);
    for (const [index, place] of places.entries()) all.setMatrixAt(index, place.multiply(own));
    all.name = name;
    return all;
  }

  const middle = (low, high) => (low + high) / 2;

  // 棚。置く場所と荷の高さは、すべて計算の箱から決める。モデルの正面は+z、棚の通路側の面は+xなので、左へ90度回す。
  function buildRacks(THREE, { rack, pallet }, racks) {
    const at = (x, y, z, height = 1) => new THREE.Matrix4().makeRotationY(Math.PI / 2).setPosition(x, y, z).scale(new THREE.Vector3(1, height, 1));
    const places = { frame: [], beam: [], pallet: [], goods: [] };
    for (const { bounds, loads, beams, posts } of racks) {
      // 手前と奥の柱は、1つの枠になっている。
      const frames = [...new Set(posts.map(({ min, max }) => middle(min.z, max.z)))];
      const levels = [...new Set(beams.map(({ max }) => max.y))];
      for (const z of frames) places.frame.push(at(bounds.max.x, 0, z));
      for (const [index, z] of frames.slice(1).entries()) {
        for (const y of levels) places.beam.push(at(bounds.max.x, y, middle(frames[index], z)));
      }
      for (const { pallet: base, goods } of loads) {
        const [x, z] = [middle(base.min.x, base.max.x), middle(base.min.z, base.max.z)];
        places.pallet.push(at(x, base.min.y, z));
        if (goods) places.goods.push(at(x, goods.min.y, z, goods.max.y - goods.min.y));
      }
    }
    return Object.entries(places).filter(([, items]) => items.length)
      .map(([name, items]) => repeated(THREE, name === "frame" || name === "beam" ? rack : pallet, name, items));
  }

  // 車。部品の名前は body、mast、inner（内側のマスト）、forks、load、steer。
  function buildForklift({ forklift, pallet }, vehicle) {
    const model = forklift.clone();
    model.getObjectByName("forks").position.y += FORK_RAISE;
    model.getObjectByName("inner").position.y += FORK_RAISE / 2;
    const carried = carriedLoad(vehicle);
    if (carried) {
      const load = pallet.clone();
      const goods = load.getObjectByName("goods");
      goods.visible = !!carried.goods;
      if (carried.goods) goods.scale.y = carried.goods.max.y - carried.goods.min.y;
      model.getObjectByName("load").add(load);
    }
    return { model, steer: model.getObjectByName("steer") };
  }

  globalThis.ForkliftModelParts = { read, dispose, buildRacks, buildForklift };
})();
