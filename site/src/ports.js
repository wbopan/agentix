import { Box3, Ray, Vector3 } from 'three'

// Pick an interior point in the solid tube, never in its opening. The two
// anchors define one straight line, even when the peers have different axes.
function anchor(u, v) {
  if (u.k === 2) return u.p
  const p = v.p.clone().sub(u.p).applyQuaternion(u.q.clone().invert())
  if (u.k === 0) p.z = 0
  else p.y = 0
  if (p.lengthSq() < 1e-12) p.x = 1
  if (u.k === 0)
    p.multiplyScalar(0.72 / Math.pow((p.x / 0.83) ** 4 + p.y ** 4, 0.25))
  else p.normalize().multiplyScalar(0.765)
  return p.multiplyScalar(u.r).applyQuaternion(u.q).add(u.p)
}

// The lathed and swept meshes store adjacent faces together. Cull runs of
// triangles in local space, sharing the same bounds across all instances.
const ranges = new WeakMap()
const a = new Vector3(),
  b = new Vector3(),
  c = new Vector3(),
  hit = new Vector3()
function blocks(position) {
  if (ranges.has(position)) return ranges.get(position)
  const result = []
  for (let start = 0; start < position.count; start += 96) {
    const end = Math.min(position.count, start + 96)
    const box = new Box3()
    for (let i = start; i < end; i++)
      box.expandByPoint(a.fromBufferAttribute(position, i))
    result.push({ start, end, box })
  }
  ranges.set(position, result)
  return result
}

const ray = new Ray()
function port(u, origin, direction) {
  const inv = u.q.clone().invert()
  ray.origin.copy(origin).sub(u.p).applyQuaternion(inv).divideScalar(u.r)
  ray.direction.copy(direction).applyQuaternion(inv)
  const position = u.geometry.attributes.position
  // The last exit includes the crown, bevels and any raised machined lip.
  let distanceSq = 0
  for (const { start, end, box } of blocks(position)) {
    if (!ray.intersectsBox(box)) continue
    for (let i = start; i < end; i += 3) {
      a.fromBufferAttribute(position, i)
      b.fromBufferAttribute(position, i + 1)
      c.fromBufferAttribute(position, i + 2)
      if (ray.intersectTriangle(a, b, c, false, hit))
        distanceSq = Math.max(distanceSq, hit.distanceToSquared(ray.origin))
    }
  }
  if (!distanceSq) return null
  return origin.clone().addScaledVector(direction, u.r * Math.sqrt(distanceSq))
}

export function bridge(u, v, pipe, signal) {
  const left = anchor(u, v),
    right = anchor(v, u)
  const dir = right.clone().sub(left).normalize()
  const start = port(u, left, dir)
  const end = port(v, right, dir.clone().negate())
  if (!start || !end) return
  const span = end.clone().sub(start).dot(dir)
  if (span <= 0) return
  const radius = Math.min(0.082, Math.min(u.r, v.r) * 0.123, span / 3.4)
  pipe(start, end, radius, signal)
}
