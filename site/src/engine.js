import * as T from 'three'
import { bridge } from './ports.js'
import { V, studio } from './model.js'
import {
  clamp,
  smooth,
  shots,
  flight,
  parents,
  compositions,
  branch,
} from './layout.js'
const $ = (s) => document.querySelector(s)
const rect = (el) => el.getBoundingClientRect()
const matrix = (p, q, x, y = x, z = x) =>
  new T.Matrix4().compose(p, q, V(x, y, z))
const zero = new T.Quaternion()
function place(o, m) {
  o.setMatrixAt(o.count++, m)
}
function polar(points) {
  const turn = (a, b, c) =>
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
  const half = (list) => {
    const out = []
    for (const p of list) {
      while (out.length > 1 && turn(out.at(-2), out.at(-1), p) <= 0) out.pop()
      out.push(p)
    }
    return out.slice(0, -1)
  }
  const ordered = points.sort((a, b) => a.x - b.x || a.y - b.y)
  return [...half(ordered), ...half(ordered.reverse())]
}
export async function mount(canvas, gl, motion) {
  const lite = matchMedia('(pointer:coarse)').matches || innerWidth < 741
  const api = studio(canvas, gl, lite),
    { renderer, camera, forms, pipe, ao } = api
  const arts = Array.from(document.querySelectorAll('.art')),
    give = $('.give'),
    main = $('main'),
    grow = $('#grow'),
    headline = $('#hero .text')
  const debug = location.search.includes('inspect'),
    poster = location.search.includes('poster')
  let w,
    h,
    dpr,
    raf,
    active = false,
    frames = 0,
    lastDraw = 0,
    down,
    hover,
    move = 0,
    aim = 0,
    intro = -1e5,
    flash = -1e5,
    pulse = -1e5,
    channel = false,
    serial = 0
  const fadeTime = 260
  const visitors = [[], []],
    hitboxes = [],
    telemetry = []
  const extents = forms.map((mesh) => {
    const a = mesh.geometry.attributes.position,
      unique = new Map()
    for (let i = 0; i < a.count; i++) {
      const v = V().fromBufferAttribute(a, i)
      unique.set(
        v
          .toArray()
          .map((x) => Math.round(x * 60))
          .join('/'),
        v,
      )
    }
    return [...unique.values()]
  })
  // All parts clear the floor even under the oblique viewpoints.
  function seat(node) {
    const y = Math.min(
      ...extents[node.k].map((v) => v.clone().applyQuaternion(node.q).y),
    )
    node.foot = extents[node.k]
      .map((v) => v.clone().applyQuaternion(node.q))
      .find((v) => v.y === y)
    node.rest = -y * node.r
    node.p.y = Math.max(node.rest, node.p.y)
  }
  for (const [nodes] of compositions) nodes.forEach(seat)
  function request() {
    if (!raf && active && !document.hidden) raf = requestAnimationFrame(draw)
  }
  function size() {
    w = innerWidth
    h = innerHeight
    dpr = Math.min(
      Math.max(1.25, devicePixelRatio),
      lite ? 2.5 : 2,
      Math.max(1, Math.sqrt(14300000 / (w * h))),
    )
    renderer.setPixelRatio(dpr)
    renderer.setSize(w, h, false)
    canvas.style.height = h + 'px'
    request()
  }
  function update() {
    active = !motion.matches && !gl.isContextLost()
    if (!active) document.body.classList.remove('live')
    give.hidden = !active
    canvas.hidden = !active
    if (active) size()
    else {
      cancelAnimationFrame(raf)
      raf = 0
    }
  }
  function spawn(press, now) {
    const { beat, node } = press
    const list = visitors[beat]
    const current = list.filter((n) => !n.retire)
    // Once a pair has answered, pass further requests on to the other groups.
    const peers = [...press.points.keys()].filter((p) => !p.born)
    const parent =
      press.created < 2 ? node : peers[(serial * 5 + 1) % peers.length]
    const posed = (n) => press.points.get(n) ?? n
    const next = branch(
      posed(parent),
      [...peers, ...current].map(posed),
      press.camera,
      serial++,
    )
    if (!next) return
    if (current.length >= (lite ? 18 : 28)) {
      const leaf = current.find(
        (n) => n !== node && !current.some((child) => child.parent === n),
      )
      if (leaf) leaf.retire = now
      else return
    }
    seat(next)
    next.parent = parent
    next.born = now
    list.push(next)
    press.created++
    $('.sr').textContent =
      'Started ' + press.created + (press.created === 1 ? ' agent' : ' agents')
  }
  function draw() {
    // Keep the gesture timeline in wall time even if a slow compositor
    // dispatches a batch of animation frames late.
    const now = performance.now()
    raf = 0
    if (!active || document.hidden) return
    if (!frames && !scrollY && !poster) intro = now + 120
    const dt = now - lastDraw
    lastDraw = now
    let again = false
    if (down && down.beat < 2 && down.created < 12) {
      while (
        down.created < 12 &&
        now - down.time >= down.threshold + down.created * 120
      ) {
        const before = down.created
        spawn(down, down.time + down.threshold + before * 120)
        if (before === down.created) break
      }
      again = down.created < 12
    }
    if (Math.abs(aim - move) > 0.001) {
      move += (aim - move) * (1 - Math.exp(-dt / 55))
      again = true
    } else move = aim
    hitboxes.length = telemetry.length = 0
    // Use the same render target for motion and rest. Adjust shadow taps only
    // for a dense branch, keeping all foreground silhouettes at native resolution.
    const animating =
      !!down || visitors[0].some((n) => now - (n.retire || n.born) < 540)
    const density = dpr
    renderer.info.reset()
    renderer.setViewport(0, 0, w, h)
    renderer.clear()
    const appTop = rect($('#app')).top / h
    const distance = grow.offsetTop + (grow.offsetHeight - h) / 2
    const travel = clamp(scrollY / distance)
    const progress = smooth(travel, 0, 1)
    const stacked = matchMedia(
      '(max-aspect-ratio:1/1),(max-width:740px)',
    ).matches
    // In portrait both captions occupy the same area below the moving sculpture.
    // Slide them as one strip so the second caption follows the first immediately.
    const slides = stacked && !poster
    const slide = smooth(travel, 0.24, 0.53)
    headline.style.setProperty(
      '--exit',
      slides
        ? 'translate(' +
            -slide * w +
            'px,' +
            Math.min(scrollY, distance * 0.53) +
            'px)'
        : 'none',
    )
    grow.style.setProperty(
      '--entry',
      slides
        ? 'translate(' +
            (1 - slide) * w +
            'px,' +
            Math.min(0, scrollY - distance) +
            'px)'
        : 'none',
    )
    const elapsed = now - intro
    for (const [beat, art] of arts.entries()) {
      if (!poster && beat === 1) continue
      const shared = beat === 0 && !poster
      const b = rect(art).toJSON()
      if (shared) {
        // Match the poster's rounded box on the native pixel grid. Keep
        // fractional CSS coordinates if the compositor resamples the canvas.
        if (stacked && dpr === devicePixelRatio) {
          b.width = Math.round(b.right) - Math.round(b.left)
          b.height =
            Math.round(b.bottom + scrollY) - Math.round(b.top + scrollY)
          b.left = Math.round(b.left)
          b.top = Math.round(b.top + scrollY) - scrollY
        }
        const target = rect(arts[1])
        for (const k of ['left', 'width', 'height'])
          b[k] = T.MathUtils.lerp(b[k], target[k], progress)
        b.top =
          T.MathUtils.lerp(
            b.top + scrollY,
            target.top + scrollY - distance,
            progress,
          ) - Math.max(0, scrollY - distance)
        b.bottom = b.top + b.height
      }
      // Carry the folio out with its heading, above the app's incoming copy.
      if (beat === 3 && !poster) {
        const carry = stacked ? 0.012 : 0.165
        const shift =
          h *
          carry *
          smooth(0.84 - appTop, 0, 0.32) *
          (1 - smooth(0.84 - appTop, 0.32, 0.7))
        b.top += shift
        b.bottom += shift
      }
      if (b.bottom < 0 || b.top > h || !b.width) continue
      const offset = (b.top + b.height / 2 - h * 0.5) / h
      if (Math.abs(offset) > (poster ? 0.32 : 0.625)) continue
      // Skip neighboring sets that are already beyond the viewport after the dolly.
      const dolly =
        beat === 3 && offset < 0
          ? 0
          : smooth(Math.abs(offset), 0.31, 0.56) * 1.6
      const extent = (b.height * 0.66) / (1 + dolly)
      if (Math.abs(offset) * h > 0.5 * h + extent) continue
      const time = poster
        ? 0.5
        : beat === 0
          ? 0.5 + clamp(-rect($('#hero')).top / h) * 0.47
          : clamp(0.5 - offset * 0.74)
      const [rail, target, angle] = shots[beat]
      const focus = shared ? target.clone().lerp(shots[1][1], progress) : target
      const fov = shared
        ? T.MathUtils.lerp(angle, shots[1][2], progress)
        : angle
      // The tablet and phone composition must fit inside the poster on all sides.
      const inset =
        beat === 0 && (stacked || location.search.includes('portrait'))
          ? 1 - progress
          : 0
      const scale = 1.32 - 0.144 * inset
      const view = {
        width: b.width * scale,
        height: b.height * scale,
        x: b.left - ((scale - 1) * b.width) / 2 - 0.024 * inset * b.width,
        y: b.top - ((scale - 1) * b.height) / 2,
      }
      // The shadow pass restores the viewport with floor() while the
      // initial pass uses round(). Snap once so both passes agree.
      const snap = (v) => Math.round(v * density) / density
      renderer.setViewport(
        snap(view.x),
        snap(h - view.y - view.height),
        snap(view.width),
        snap(view.height),
      )
      camera.fov =
        (360 / Math.PI) * Math.atan(Math.tan((fov * Math.PI) / 360) * 1.32)
      camera.aspect = b.width / b.height
      camera.position.copy(
        beat === 0
          ? flight.getPointAt(shared ? travel : 0)
          : beat === 1
            ? flight.getPointAt(1)
            : rail.getPointAt(time),
      )
      camera.position.lerp(focus, -dolly)
      camera.position.x += move * 0.42
      camera.lookAt(focus)
      camera.updateMatrixWorld()
      camera.updateProjectionMatrix()
      const project = (p) => {
        const v = p.clone().project(camera)
        return {
          x: view.x + (0.5 + 0.5 * v.x) * view.width,
          y: view.y + (0.5 - 0.5 * v.y) * view.height,
        }
      }
      api.reset(animating, beat === 3)
      api.boundary.value
        .set(b.left, h - b.bottom, b.width, b.height)
        .multiplyScalar(density)
      const [founders, routes] = compositions[beat]
      const [grown, network] = compositions[1]
      const base = shared
        ? [...founders, ...grown.slice(founders.length)]
        : founders
      const edges = shared ? network : routes
      if (beat < 2)
        visitors[beat] = visitors[beat].filter(
          (n) => !n.retire || now - n.retire < fadeTime,
        )
      const extra = visitors[beat] || []
      const points = new Map()
      const near = beat === 2 && Math.abs(offset) < 0.32
      if (beat === 2) {
        if (near && !channel) pulse = now
        channel = near
      }
      let shotCamera
      for (const [id, n] of [...base, ...extra].entries()) {
        const t = n.born ? smooth(now, n.born, n.born + 520) : 1
        const vanish = n.retire ? smooth(now, n.retire, n.retire + fadeTime) : 0
        if (t < 1 || vanish) again = true
        const dest = shared && id < founders.length ? grown[id] : n
        const sprout = shared && parents[id] !== undefined
        // Open the branch from the parent's surface after the camera clears
        // the foreground glass. Keep its socket and its peer a single unit.
        const start = 0.615 + (id - founders.length) * 0.013
        const unfold = sprout ? smooth(travel, start, start + 0.205) : 1
        if (sprout && !unfold) continue
        const r =
          T.MathUtils.lerp(n.r, dest.r, progress) *
          t *
          (1 - vanish) *
          (0.52 + 0.48 * unfold)
        if (r < 0.003) continue
        const pos = n.p.clone().lerp(dest.p, progress)
        if (sprout) {
          const parent = points.get(base[parents[id]])
          const distance = pos.distanceTo(parent.p)
          const edge = Math.min(1, (parent.r + r * 0.75) / distance)
          pos.lerp(parent.p, (1 - edge) * (1 - unfold))
        }
        if (n.born) pos.lerp(points.get(n.parent)?.p || n.parent.p, 1 - t)
        const demo =
          shared && id === 0 ? Math.sin(Math.PI * smooth(elapsed, 235, 790)) : 0
        if (shared && !n.born && id > 0 && elapsed < 1100) {
          const start = 230 + id * 32
          const drift = Math.sin(Math.PI * smooth(elapsed, start, start + 565))
          pos.addScaledVector(
            V(Math.cos(id * 2.4), 0.9, Math.sin(id * 2.4)),
            drift * 0.18,
          )
        }
        const press =
          (beat === 0 || beat === 4) && id === 0
            ? Math.sin(Math.PI * clamp((now - flash) / 490))
            : 0
        if (elapsed < 1120 || now - flash < 510) again = true
        const lift = hover === n ? 0.105 : 0
        pos.y += lift
        const q = n.q
          .clone()
          .slerp(dest.q, progress)
          .multiply(
            new T.Quaternion().setFromAxisAngle(
              V(0, 1, 0),
              0.22 * Math.max(press, demo, down?.node === n ? 1 : 0),
            ),
          )
        if (id === 0 && (beat === 0 || beat === 4)) {
          const axis = V(0, 1, 0).applyQuaternion(q)
          // The inlay follows the 0.602 / 0.409 shoulder of the lathe.
          api.cue.material.emissiveIntensity =
            1.1 + demo * 4 + lift * 20 + press * 2
          place(
            api.cue,
            matrix(pos.clone().addScaledVector(axis, r * 0.409), q, r),
          )
          if (shared && elapsed > 0 && elapsed < 430) {
            const t = smooth(elapsed, 0, 430)
            const task = pos
              .clone()
              .addScaledVector(axis, r * (0.32 + 2.2 * (1 - t)))
            task.x -= 1.64 * (1 - t)
            place(
              api.task,
              matrix(
                task,
                q,
                r * smooth(t, 0, 0.19) * (1 - smooth(t, 0.71, 1)),
              ),
            )
          }
        }
        const m = matrix(pos, q, r)
        const peripheral =
          n.born || sprout || (beat === 1 && id >= compositions[0][0].length)
        const part = (n.retire ? api.retiring : peripheral ? api.small : forms)[
          n.k
        ]
        points.set(n, { p: pos, r, q, k: n.k, geometry: part.geometry })
        const lit =
          beat === 2 && id === 1 ? smooth(now, pulse + 420, pulse + 600) : 0
        part.setColorAt(
          part.count,
          new T.Color().setScalar(
            n.retire ? 1 - vanish : 1 + lit * 0.86 + lift * 2,
          ),
        )
        place(part, m)
        const above = Math.max(
          0,
          pos.y - T.MathUtils.lerp(n.rest, dest.rest, progress),
        )
        const span = 4.1 * r + 0.83 * above
        ao.setColorAt(ao.count, new T.Color(0.64 / (1 + above * 2.1), 0, 0))
        place(ao, matrix(V(pos.x, 0.008, pos.z), zero, span, 1, span))
        if (above < 0.27 && !n.born) {
          const foot = pos
            .clone()
            .addScaledVector(n.foot.clone().lerp(dest.foot, progress), r)
          foot.y = 0.01
          ao.setColorAt(ao.count, new T.Color(0.76 * (1 - above / 0.27), 0, 0))
          place(ao, matrix(foot, zero, 1.85 * r, 1, 1.45 * r))
        }
        const center = project(pos)
        const px =
          (r * view.height) /
          (2 *
            Math.tan((camera.fov * Math.PI) / 360) *
            camera.position.distanceTo(pos))
        if (beat === 0 && id === 0) {
          const hull = polar(
            extents[n.k].map((v) => project(v.clone().applyMatrix4(m))),
          )
          const left = Math.min(...hull.map((a) => a.x)),
            top = Math.min(...hull.map((a) => a.y))
          const parent = rect(give.parentElement)
          give.classList.toggle(
            'invite',
            hover === n && !down && !extra.length && !scrollY,
          )
          give.style.transform =
            'translate(' +
            (left - parent.left) +
            'px,' +
            (top - parent.top) +
            'px)'
          give.style.width = Math.max(...hull.map((a) => a.x)) - left + 'px'
          give.style.height = Math.max(...hull.map((a) => a.y)) - top + 'px'
          give
            .querySelector('polygon')
            .setAttribute(
              'points',
              hull.map((a) => [a.x - left, a.y - top].join(',')).join(' '),
            )
        }
        if (beat < 2 || beat === 2 || beat === 4) {
          shotCamera ??= camera.clone()
          hitboxes.push({
            ...center,
            r: px,
            beat,
            node: n,
            points,
            camera: shotCamera,
          })
        }
        if (debug)
          telemetry.push({
            ...center,
            r: px,
            id,
            beat,
            visitor: !!n.born,
            triangles: part.geometry.attributes.position.count / 3,
          })
      }
      function connect(a, b, signal = -1) {
        const A = points.get(a),
          B = points.get(b)
        if (!A || !B) return
        bridge(A, B, pipe, signal)
      }
      for (const [order, [i, j]] of edges.entries())
        connect(
          base[i],
          base[j],
          beat === 2
            ? (now - pulse) / 600
            : shared && elapsed < 1120
              ? (elapsed - 230 - order * 35) / 440
              : -1,
        )
      for (const n of extra) connect(n.parent, n)
      if (beat === 2 && now - pulse < 660) again = true
      if (beat === 3) {
        place(api.spine, matrix(V(-2.06, 1.91, -1.37), zero, 1))
        for (let j = 0; j < 6; j++) {
          const y = 0.39 + 0.51 * j,
            x = 0.15 + j * 0.071
          const q = new T.Quaternion().setFromAxisAngle(
            V(0, 1, 0),
            0.052 * j - 0.24,
          )
          place(api.folio, matrix(V(x, y, 0), q, 1, 0.158, 1))
          const lip = V(0, 0, 1.535)
            .applyQuaternion(q)
            .add(V(x, y, 0))
          place(api.trim, matrix(lip, q, 1))
          const port = V(-2.08, 0, -0.66)
            .applyQuaternion(q)
            .add(V(x, y, 0))
          pipe(V(-2.06, y, -1.37), port, 0.042)
        }
        base.forEach((n, i) => {
          const p = V(-2.08, 0.58 + i * 1.38, -1.37)
          pipe(p, n.p.clone().lerp(p, 0.1), 0.054)
        })
      }
      api.render()
    }
    document.body.classList.add('live')
    canvas.dataset.settled = String(!again && !animating)
    canvas.dataset.frames = ++frames
    canvas.dataset.stats = JSON.stringify([
      renderer.info.render.calls,
      renderer.info.render.triangles,
    ])
    if (debug) canvas.dataset.layout = JSON.stringify(telemetry)
    if (again || (animating && !down)) request()
  }
  function hit(e) {
    if (e.target.closest('a,button,header,.text,.intro')) return
    return hitboxes
      .filter(
        (a) =>
          Math.hypot(a.x - e.clientX, a.y - e.clientY) <
          Math.max(22, a.r * 1.14),
      )
      .sort(
        (a, b) =>
          Math.hypot(a.x - e.clientX, a.y - e.clientY) -
          Math.hypot(b.x - e.clientX, b.y - e.clientY),
      )[0]
  }
  function start(box, x, y, touch = false) {
    if (!active || !box || box.node.retire) return
    down = {
      ...box,
      x,
      y,
      time: performance.now(),
      created: 0,
      threshold: touch ? 320 : 160,
      initial: visitors[box.beat]?.filter((n) => !n.retire),
      status: $('.sr').textContent,
    }
    // Gesture time is independent of the GPU frame queue.
    const press = down
    if (box.beat < 2) {
      const tick = () => {
        if (down !== press || press.created >= 12) return
        const due = press.time + press.threshold + press.created * 120
        if (performance.now() >= due) {
          const before = press.created
          spawn(press, due)
          if (before === press.created) return
          request()
        }
        press.timer = setTimeout(
          tick,
          Math.max(
            0,
            press.time +
              press.threshold +
              press.created * 120 -
              performance.now(),
          ),
        )
      }
      press.timer = setTimeout(tick, press.threshold)
    }
    request()
  }
  // Browsers may deliver a delayed pan after previews have already appeared.
  // Commit branches on release only. Restore the previous graph on a swipe.
  function cancel() {
    if (!down) return
    if (down.initial && down.created) {
      visitors[down.beat] = down.initial
      for (const n of down.initial) delete n.retire
      $('.sr').textContent = down.status
    }
    clearTimeout(down.timer)
    down = null
    request()
  }
  function release() {
    if (!down) return
    const now = performance.now()
    if (down.beat < 2) {
      const count = Math.min(
        12,
        Math.max(2, 1 + Math.floor((now - down.time - down.threshold) / 120)),
      )
      for (let i = down.created, start = i; i < count; i++)
        spawn(
          down,
          count === 2
            ? now + (i - start) * 65
            : down.time + down.threshold + i * 120,
        )
    } else if (down.beat === 2) pulse = now
    else flash = now
    clearTimeout(down.timer)
    down = null
    request()
  }
  main.addEventListener('pointerdown', (e) => {
    if (e.isPrimary && !e.button)
      start(hit(e), e.clientX, e.clientY, e.pointerType === 'touch')
  })
  main.addEventListener('pointermove', (e) => {
    if (!active) return
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8) cancel()
    if (e.pointerType === 'mouse') {
      hover = hit(e)?.node
      main.style.cursor = hover ? 'pointer' : ''
      aim = e.clientX / w - 0.5
      request()
    }
  })
  addEventListener('pointerup', release)
  addEventListener('pointercancel', cancel)
  addEventListener('press-seed', () => {
    flash = performance.now()
    request()
  })
  give.onkeydown = (e) => {
    if (e.code === 'Space' && !e.repeat)
      start(hitboxes.find((n) => n.beat === 0))
  }
  give.onclick = () => {
    if (!down) start(hitboxes.find((n) => n.beat === 0))
    release()
  }
  give.onblur = () => {
    if (down && down.x === undefined) cancel()
  }
  addEventListener('resize', size)
  addEventListener('scroll', () => {
    cancel()
    hover = null
    aim = 0
    main.style.cursor = ''
    request()
  })
  document.addEventListener('visibilitychange', request)
  motion.addEventListener('change', update)
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault()
    update()
  })
  canvas.addEventListener('webglcontextrestored', update)
  await renderer.compileAsync(api.scene, camera)
  document.body.append(canvas)
  update()
}
