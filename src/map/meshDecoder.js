// Pure binary glTF building decoder + facade vertical-limits precomputation.
// Runs identically inside Web Workers and as a main-thread fallback.

export async function gunzipBuffer(buffer) {
  const magic = new Uint8Array(buffer, 0, 2);
  if (magic[0] !== 0x1f || magic[1] !== 0x8b) return buffer;
  return new Response(
    new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
}

export function decodeBuildingBuffers(buffer) {
  const header = new DataView(buffer);
  if (
    header.getUint32(0, true) !== 0x46546c67 ||
    header.getUint32(4, true) !== 2
  ) {
    throw Error("建筑文件格式错误");
  }
  const jsonLength = header.getUint32(12, true);
  const spec = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)),
  );
  const binary = 28 + jsonLength;
  const [positions, indices] = spec.accessors;
  const packed = new Int16Array(buffer, binary, positions.count * 4);
  const node = spec.nodes[0];
  const [ox, oy, oz] = node.translation || [0, 0, 0];
  const [sx, sy, sz] = node.scale;

  const xyz = new Float32Array(positions.count * 3);
  for (let n = 0; n < positions.count; n++) {
    xyz[n * 3] = ox + packed[n * 4] * sx;
    xyz[n * 3 + 1] = oy + packed[n * 4 + 1] * sy;
    xyz[n * 3 + 2] = oz + packed[n * 4 + 2] * sz;
  }

  const indexView = spec.bufferViews[1];
  const Index = indices.componentType === 5123 ? Uint16Array : Uint32Array;
  const indexSlice = new Index(
    buffer,
    binary + indexView.byteOffset,
    indices.count,
  );
  // Copy into standalone TypedArray so the original decompressed buffer can be GC'd / transferred cleanly.
  const indexArray = new Index(indexSlice);

  // Precompute vertical wall limits [baseY, roofY] per vertex from all wall triangles (|ny| < 0.38).
  const limits = new Float32Array(positions.count * 2);
  const filled = new Uint8Array(positions.count);
  for (let i = 0; i < indexArray.length; i += 3) {
    const a = indexArray[i], b = indexArray[i + 1], c = indexArray[i + 2];
    const ax = xyz[a * 3], ay = xyz[a * 3 + 1], az = xyz[a * 3 + 2];
    const bx = xyz[b * 3], by = xyz[b * 3 + 1], bz = xyz[b * 3 + 2];
    const cx = xyz[c * 3], cy = xyz[c * 3 + 1], cz = xyz[c * 3 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-4 || Math.abs(ny) / nLen > 0.38) continue;
    const lo = Math.min(ay, by, cy);
    const hi = Math.max(ay, by, cy);
    if (hi - lo < 0.25) continue;
    for (const v of [a, b, c]) {
      if (!filled[v]) {
        limits[v * 2] = lo;
        limits[v * 2 + 1] = hi;
        filled[v] = 1;
      } else {
        if (lo < limits[v * 2]) limits[v * 2] = lo;
        if (hi > limits[v * 2 + 1]) limits[v * 2 + 1] = hi;
      }
    }
  }
  // Propagate wall [baseY, roofY] across shared roof triangles cleanly.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < indexArray.length; i += 3) {
      const a = indexArray[i], b = indexArray[i + 1], c = indexArray[i + 2];
      const ref = filled[a] ? a : filled[b] ? b : filled[c] ? c : -1;
      if (ref < 0) continue;
      const lo = limits[ref * 2], hi = limits[ref * 2 + 1];
      for (const v of [a, b, c]) {
        if (!filled[v]) {
          limits[v * 2] = Math.min(lo, xyz[v * 3 + 1]);
          limits[v * 2 + 1] = Math.max(hi, xyz[v * 3 + 1]);
          filled[v] = 1;
        }
      }
    }
  }
  for (let v = 0; v < positions.count; v++) {
    if (!filled[v]) {
      const y = xyz[v * 3 + 1];
      limits[v * 2] = y - 6;
      limits[v * 2 + 1] = y;
    }
  }

  // Compute per-building connected-component metadata: [centroidX, centroidZ, footprintSpan, aspect]
  // Locks every wall & roof vertex of an individual building to its exact real satellite rooftop!
  const vCount = positions.count;
  const parent = new Int32Array(vCount);
  for (let i = 0; i < vCount; i++) parent[i] = i;
  const findRoot = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let c = x;
    while (c !== r) {
      const nxt = parent[c];
      parent[c] = r;
      c = nxt;
    }
    return r;
  };
  for (let i = 0; i < indexArray.length; i += 3) {
    const ra = findRoot(indexArray[i]);
    const rb = findRoot(indexArray[i + 1]);
    const rc = findRoot(indexArray[i + 2]);
    if (rb !== ra) parent[rb] = ra;
    if (rc !== ra) parent[rc] = ra;
  }

  const minX = new Float32Array(vCount).fill(Infinity);
  const maxX = new Float32Array(vCount).fill(-Infinity);
  const minY = new Float32Array(vCount).fill(Infinity);
  const minZ = new Float32Array(vCount).fill(Infinity);
  const maxZ = new Float32Array(vCount).fill(-Infinity);
  const sumX = new Float32Array(vCount);
  const sumZ = new Float32Array(vCount);
  const cnt = new Uint32Array(vCount);

  for (let v = 0; v < vCount; v++) {
    const r = findRoot(v);
    const vx = xyz[v * 3];
    const vy = xyz[v * 3 + 1];
    const vz = xyz[v * 3 + 2];
    if (vx < minX[r]) minX[r] = vx;
    if (vx > maxX[r]) maxX[r] = vx;
    if (vy < minY[r]) minY[r] = vy;
    if (vz < minZ[r]) minZ[r] = vz;
    if (vz > maxZ[r]) maxZ[r] = vz;
    sumX[r] += vx;
    sumZ[r] += vz;
    cnt[r]++;
  }

  // bldgMeta: [centroidX, centroidZ, bldgMinBaseY, floor(spanM) + clamp(aspect * 0.1, 0.05, 0.95)]
  const bldgMeta = new Float32Array(vCount * 4);
  for (let v = 0; v < vCount; v++) {
    const r = parent[v];
    const c = cnt[r] || 1;
    const dx = Math.max(1.5, maxX[r] - minX[r]);
    const dz = Math.max(1.5, maxZ[r] - minZ[r]);
    const hiD = dx > dz ? dx : dz;
    const loD = dx > dz ? dz : dx;
    const span = Math.max(2, Math.min(999, Math.round(Math.hypot(dx, dz))));
    const aspectFrac = Math.min(0.95, Math.max(0.05, (hiD / loD) * 0.1));
    bldgMeta[v * 4] = sumX[r] / c;
    bldgMeta[v * 4 + 1] = sumZ[r] / c;
    bldgMeta[v * 4 + 2] = Number.isFinite(minY[r]) ? minY[r] : limits[v * 2];
    bldgMeta[v * 4 + 3] = span + aspectFrac;
  }

  return { positions: xyz, indices: indexArray, limits, bldgMeta };
}
