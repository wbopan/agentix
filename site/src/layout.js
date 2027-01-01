import * as T from 'three'
import { V } from './model.js'
export const clamp = (x) => Math.max(0, Math.min(1, x))
export const smooth = (x, a, b) => T.MathUtils.smoothstep(x, a, b)
const arc = (points) =>
  new T.CatmullRomCurve3(
    points.map((p) => V(...p)),
    false,
    'centripetal',
  )
// Each shot has a physical rail, in world units. The camera can crane and
// dolly without changing object scale or reassigning engine colors.
export const flight = arc([
  [0.8, 7.15, 13.48],
  [3.91, 5.84, 12.12],
  [5.5, 7.6, 10.82],
  [3.4, 10.9, 11.25],
])
export const shots = [
  [
    arc([
      [-4, 8, 14],
      [0.8, 7.15, 13.48],
      [5.7, 5.7, 11.8],
    ]),
    V(0.02, 1.86, 0),
    31,
  ],
  [
    arc([
      [5.7, 5.7, 11.8],
      [2.6, 8.7, 13.2],
      [-5, 9, 11.4],
    ]),
    V(0, 1.63, 0),
    35,
  ],
  [
    arc([
      [-5, 9, 11.4],
      [-0.6, 4.28, 8.87],
      [4.4, 3.21, 8.56],
    ]),
    V(0, 1.35, 0),
    26,
  ],
  [
    arc([
      [4.4, 3.21, 8.56],
      [5.3, 7.32, 11.2],
      [2.1, 10, 11.7],
    ]),
    V(0, 1.94, 0),
    34,
  ],
  [
    arc([
      [2.1, 10, 11.7],
      [1.8, 7.6, 13],
      [0.8, 7, 14],
    ]),
    V(0, 1.6, 0),
    27,
  ],
]
function node(k, x, y, z, r, a = 0, b = 0, c = 0) {
  return {
    k,
    p: V(x, y, z),
    r,
    q: new T.Quaternion().setFromEuler(new T.Euler(a, b, c, 'YXZ')),
  }
}
export const hero = [
  node(1, -1.86, 0.84, 2.29, 1.52, 0.64, 0.24, -0.36),
  node(0, -3.61, 2.54, -0.39, 0.84, -0.14, 0.55, 0.28),
  node(2, -2.23, 3.66, -1.4, 0.71, 0.29, 0.61, -0.34),
  node(0, 0.25, 3.52, -1.47, 0.98, -0.19, -0.43, -0.24),
  node(1, 1.49, 1.18, -2.86, 0.79, 0.77, -0.2, -0.54),
  node(2, -0.58, 0.82, -1.33, 0.83, 0.15, -0.59, -0.35),
  node(2, 2.53, 0.73, 1.99, 1.58, -0.13, -0.68, 0.31),
  node(1, 2.81, 3.41, -1.23, 0.83, 0.22, -0.95, -0.74),
  node(0, 3.56, 1.28, -1.96, 0.91, 0.01, -0.54, 0.15),
]
const web = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
  [4, 5],
  [4, 8],
  [8, 7],
  [7, 6],
  [6, 0],
  [0, 5],
  [3, 7],
]
// The nine founding peers stay connected throughout the dolly.
const targets = [
  [-2.23, 0.72, 2.15],
  [-3.39, 1.28, 1.21],
  [-3.32, 2.3, -0.39],
  [-0.45, 2.35, -2.87],
  [1.24, 1.26, -3.08],
  [-0.28, 1.39, 0.06],
  [2.11, 0.79, 2.07],
  [3.11, 1.62, 0.09],
  [3.57, 1.01, -2.34],
]
const expanded = targets.map((p, i) =>
  node(
    hero[i].k,
    ...p,
    0.624 + (i % 3) * 0.047,
    0.39 + 0.45 * Math.cos(i),
    i * 0.92,
    0.42 * Math.sin(i),
  ),
)
export const links = [...web]
export const parents = []
for (const [origin, k, x, y, z] of [
  [0, 0, -1.94, 1.78, 3.22],
  [0, 2, -3.7, 0.48, 2.27],
  [1, 1, -4.65, 1.56, 0.45],
  [2, 0, -4.01, 1.24, -1.74],
  [2, 1, -2.89, 2.73, -2.07],
  [3, 2, -1.27, 1.53, -3.57],
  [4, 0, 1.61, 2.38, -2.57],
  [5, 1, -1.5, 1.72, 0.1],
  [5, 0, 0.17, 2.54, 0.19],
  [5, 1, 0.44, 0.6, 1.48],
  [6, 0, 1.53, 1.66, 3.07],
  [6, 1, 3.41, 0.4, 1.7],
  [7, 0, 3.29, 2.86, -0.67],
  [8, 2, 4.64, 1.76, -1.91],
]) {
  const i = expanded.length
  parents[i] = origin
  links.push([origin, i])
  expanded.push(
    node(
      k,
      x,
      y,
      z,
      0.34 + 0.092 * Math.abs(Math.sin(i)),
      0.6,
      i,
      0.58 * Math.sin(i),
    ),
  )
}
const pair = [
  node(0, -3.68, 0.72, 0.16, 1.25, -0.19, -0.5, -0.24),
  node(1, 3.53, 0.91, -0.43, 1.45, 0.82, -0.54, 0.73),
  node(2, -0.32, 1.48, -2.65, 0.72, 0.29, -0.38, -0.31),
]
const archive = [
  node(0, -3.04, 3.52, 0.14, 0.67, 0.14, 0.5, -0.35),
  node(1, -3.64, 0.85, 0.75, 0.68, 0.42, 0.3, 0.37),
  node(2, 3.12, 2.97, -1.61, 0.76, 0.21, -0.59, 0.14),
]
const close = [node(1, 0, 0.72, 0, 1.88, 0.47, 0.09, -0.59)]
export const compositions = [
  [hero, web],
  [expanded, links],
  [pair, [[0, 1]]],
  [archive, []],
  [close, []],
]
export function branch(parent, nodes, camera, j) {
  const screen = (n) => n.p.clone().project(camera)
  const occupied = nodes.map((n) => [screen(n), n.r])
  let best,
    score = -Infinity
  for (let i = 0; i < 96; i++) {
    const a = 2.4 * i + j * 0.88
    const p = parent.p
      .clone()
      .add(
        V(
          Math.cos(a),
          Math.sin(a) * 0.82,
          Math.sin(i * 0.41) * 0.81,
        ).multiplyScalar(parent.r + 0.83 + (i % 6) * 0.48),
      )
    const v = p.clone().project(camera)
    if (p.y < 0.4 || Math.abs(v.x) > 0.55 || Math.abs(v.y) > 0.54) continue
    let free = Math.min(
      ...occupied.map(
        ([q, r]) => Math.hypot((q.x - v.x) * 5, (q.y - v.y) * 4) - r,
      ),
    )
    const s = Math.min(0.64, free) - 0.055 * p.distanceTo(parent.p)
    if (s > score) {
      score = s
      best = node(
        (parent.k + 1 + (j % 2)) % 3,
        p.x,
        p.y,
        p.z,
        Math.max(0.19, Math.min(0.46, free * 0.75)),
        0.35,
        a,
        0.34 * Math.sin(j),
      )
    }
  }
  return best
}
