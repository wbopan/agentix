import * as T from 'three'
import {
  mergeGeometries,
  toCreasedNormals,
} from 'three/addons/utils/BufferGeometryUtils.js'

const pi = Math.PI
// A continuous HDR cyclorama, two strip lights, a roof diffuser and a dark flag.
export function softboxes(renderer) {
  const w = 512,
    h = 256,
    data = new Float32Array(w * h * 4)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = (x / w) * 2 * pi - pi,
        v = (y / h) * pi - 0.5 * pi
      const card = (a, b, s, t, k = 4) =>
        Math.exp(
          -Math.pow(
            Math.abs(Math.atan2(Math.sin(u - a), Math.cos(u - a)) / s),
            k,
          ) - Math.pow(Math.abs((v - b) / t), k),
        )
      const l =
        0.065 +
        0.31 * (1 + Math.sin(2.4 * v)) +
        0.42 * Math.exp(-Math.pow((v + 0.92) / 0.48, 2))
      const soft =
        6 * card(-1.02, 0.25, 0.41, 0.76) +
        3.8 * card(2.68, 0.5, 0.92, 0.26) +
        3.2 * card(0.53, 0.95, 0.7, 0.29, 2)
      const cool =
        5.4 * card(1.24, 0.12, 0.18, 0.9) +
        3 * card(-2.14, -0.24, 0.84, 0.062) +
        1.8 * card(0.07, -0.64, 0.62, 0.19)
      const i = (w * y + x) * 4
      data[i] = l + soft + cool * 0.73
      data[i + 1] = l + soft * 0.99 + cool * 0.88
      data[i + 2] = l * 1.07 + soft * 0.97 + cool
      data[i + 3] = 1
    }
  const map = new T.DataTexture(data, w, h, T.RGBAFormat, T.FloatType)
  map.mapping = T.EquirectangularReflectionMapping
  map.needsUpdate = true
  const gen = new T.PMREMGenerator(renderer),
    env = gen.fromEquirectangular(map)
  map.dispose()
  gen.dispose()
  return env.texture
}
export function tint(g, c, m, r) {
  if (g.index) g = g.toNonIndexed()
  const n = g.attributes.position.count
  for (const [key, array] of [
    ['color', new T.Color(c).toArray()],
    ['finish', [m, r]],
  ]) {
    const buf = new Float32Array(n * array.length)
    for (let j = 0; j < n; j++) buf.set(array, j * array.length)
    g.setAttribute(key, new T.BufferAttribute(buf, array.length))
  }
  return g
}
const turn = (pts, steps) =>
  new T.LatheGeometry(
    pts.map((q) => new T.Vector2(...q)),
    steps,
  )
// Sweep a convex cross section about a rounded rectangular aperture.
export function frame(lite) {
  const steps = lite ? 36 : 96
  function sweep(profile, c, m, r) {
    const vertices = [],
      indices = []
    for (let i = 0; i <= steps; i++) {
      const a = (i * pi * 2) / steps,
        cos = Math.cos(a),
        sin = Math.sin(a)
      const f = Math.pow(Math.pow(cos, 4) + Math.pow(sin, 4), -0.25)
      for (const [rad, z] of profile)
        vertices.push(0.83 * rad * cos * f, rad * sin * f, z)
      if (!i) continue
      for (let j = 0; j < profile.length - 1; j++) {
        const k = i * profile.length + j,
          l = k - profile.length
        indices.push(l, k, l + 1, k, k + 1, l + 1)
      }
    }
    const g = new T.BufferGeometry()
    g.setAttribute('position', new T.Float32BufferAttribute(vertices, 3))
    g.setIndex(indices)
    g.computeVertexNormals()
    const normal = g.attributes.normal
    for (let j = 0; j < profile.length; j++) {
      const opposite = steps * profile.length + j
      const v = new T.Vector3()
        .fromBufferAttribute(normal, j)
        .add(new T.Vector3().fromBufferAttribute(normal, opposite))
        .normalize()
      for (const k of [j, opposite]) normal.setXYZ(k, v.x, v.y, v.z)
    }
    return tint(g, c, m, r)
  }
  const profile = [
    [0.96, 0.05],
    [0.96, 0.21],
    [0.95, 0.3],
    [0.914, 0.384],
    [0.86, 0.442],
    [0.78, 0.475],
    [0.655, 0.481],
    [0.565, 0.462],
    [0.51, 0.413],
    [0.484, 0.33],
    [0.48, 0.18],
    [0.48, 0.05],
  ]
  return mergeGeometries([
    sweep(profile, 0x515359, 0.79, 0.275),
    sweep(profile.map(([a, b]) => [a, -b]).reverse(), 0x444950, 0.76, 0.25),
    sweep(
      [
        [0.96, -0.05],
        [0.952, -0.034],
        [0.952, 0.034],
        [0.96, 0.05],
      ],
      0xe78b52,
      0.81,
      0.21,
    ),
    sweep(
      [
        [0.48, 0.05],
        [0.48, -0.05],
      ],
      0xad633e,
      0.72,
      0.27,
    ),
  ])
}
// The cobalt inlay is flush with the continuous turned titanium shoulder.
export function coupling(lite, mini = false) {
  const n = mini ? 36 : lite ? 72 : 112
  const shoulder = [
    [0.995, 0.032],
    [0.993, 0.17],
    [0.98, 0.246],
    [0.946, 0.323],
    [0.89, 0.385],
    [0.825, 0.424],
    [0.73, 0.45],
    [0.66, 0.442],
    [0.602, 0.409],
    [0.576, 0.373],
  ]
  const parts = []
  for (const s of [-1, 1]) {
    const mirror = (pts) =>
      s === 1 ? pts : pts.map(([r, h]) => [r, -h]).reverse()
    parts.push(tint(turn(mirror(shoulder), n), 0x919db2, 0.93, 0.205))
    parts.push(
      tint(
        turn(
          mirror([
            [0.576, 0.373],
            [0.544, 0.315],
            [0.54, 0.212],
          ]),
          n,
        ),
        0x121d33,
        0.87,
        0.16,
      ),
    )
    if (!mini)
      parts.push(
        tint(
          turn(
            mirror([
              [0.984, 0.185],
              [0.993, 0.188],
              [0.992, 0.209],
              [0.982, 0.211],
            ]),
            n,
          ),
          0x32394b,
          0.74,
          0.25,
        ),
      )
  }
  parts.push(
    tint(
      turn(
        [
          [0.54, 0.212],
          [0.536, 0.19],
          [0.536, -0.19],
          [0.54, -0.212],
        ],
        n,
      ),
      0x0954f0,
      0.45,
      0.18,
    ),
  )
  parts.push(
    tint(
      turn(
        [
          [0.995, -0.032],
          [0.995, 0.032],
        ],
        n,
      ),
      0x054dff,
      0.34,
      0.12,
    ),
  )
  return mergeGeometries(parts)
}
export function prism() {
  const shape = new T.Shape()
  for (let i = 0; i < 8; i++) {
    const a = ((i + 0.5) * pi) / 4
    shape[i ? 'lineTo' : 'moveTo'](0.89 * Math.cos(a), 0.92 * Math.sin(a))
  }
  const g = new T.ExtrudeGeometry(shape, {
    depth: 1.06,
    bevelSegments: 5,
    bevelSize: 0.126,
    bevelThickness: 0.167,
    curveSegments: 6,
  })
  // Cut a shallow optical crown into the front of the blank. Eight planes
  // surround a broad table, with a separate normal for each polished facet.
  const blank = g.attributes.position,
    body = [],
    crown = []
  const top = 1.227
  for (let i = 0; i < blank.count; i += 3) {
    const tri = [0, 1, 2].map((j) =>
      new T.Vector3().fromBufferAttribute(blank, i + j),
    )
    if (tri.every((v) => Math.abs(v.z - top) < 1e-4)) continue
    for (const v of tri) body.push(...v.toArray())
  }
  const rim = shape
    .getPoints()
    .slice(0, 8)
    .map((v) => new T.Vector3(v.x, v.y, top))
  const table = rim.map(
    (v) => new T.Vector3(0.81 * v.x - 0.021, 0.81 * v.y + 0.018, top + 0.079),
  )
  for (let i = 0; i < 8; i++) {
    const j = (i + 1) % 8
    for (const v of [
      rim[i],
      rim[j],
      table[j],
      rim[i],
      table[j],
      table[i],
      table[i],
      table[j],
      new T.Vector3(0, 0, top + 0.079),
    ])
      crown.push(...v.toArray())
  }
  function surface(points) {
    const geo = new T.BufferGeometry()
    geo.setAttribute('position', new T.Float32BufferAttribute(points, 3))
    geo.computeVertexNormals()
    return geo
  }
  const cut = mergeGeometries([
    toCreasedNormals(surface(body), 0.51),
    surface(crown),
  ])
  g.dispose()
  return tint(cut.translate(0, 0, -0.53), 0xffffff, 0, 0.09)
}
export function glass() {
  const m = new T.MeshPhysicalMaterial({
    color: 0xedfffe,
    metalness: 0,
    roughness: 0.055,
    transmission: 1,
    ior: 1.48,
    thickness: 1.17,
    attenuationColor: 0x83b7b6,
    attenuationDistance: 2.15,
    clearcoat: 0.44,
    clearcoatRoughness: 0.092,
    specularIntensity: 1,
  })
  // The built-in volume ray reads modelMatrix. Carry the instance scale too.
  m.onBeforeCompile = (s) => {
    s.vertexShader =
      'varying float objectScale;\n' +
      s.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nobjectScale=length(instanceMatrix[1].xyz);',
      )
    s.fragmentShader =
      'varying float objectScale;\n' +
      s.fragmentShader
        .replace(
          '#include <transmission_pars_fragment>',
          T.ShaderChunk.transmission_pars_fragment.replace(
            'vec3 attenuatedColor = transmittance * transmittedLight.rgb;',
            `
      // Three clears the transmission buffer to half-alpha white. Sample
      // the studio floor where the refracted ray misses opaque geometry.
      float empty=clamp(2.*(1.-transmittedLight.a),0.,1.);
      vec3 ray=refract(-v,n,1./ior);
      float flag=smoothstep(-.48,.37,ray.x+.13*position.x+.055*position.z);
      vec3 floorLight=mix(vec3(.23,.355,.395),vec3(.84,.92,1.),flag);
      float edge=pow(1.-clamp(dot(n,v),0.,1.),2.);
      // Reflect a narrow strip light and a flag across the polished facets.
      float strip=ray.x-.48*ray.y+.19*position.x+.09*position.y;
      floorLight*=.49+.26*smoothstep(.29,.82,strip);
      floorLight+=vec3(.28,.32,.39)*exp(-pow(abs(strip-.95)*11.,2.));
      vec3 attenuatedColor=transmittance*mix(transmittedLight.rgb,floorLight,empty);
      attenuatedColor*=exp(-edge*vec3(2.9,1.8,1.7));
      transmittedLight.a=1.;`,
          ),
        )
        .replace(
          '#include <transmission_fragment>',
          T.ShaderChunk.transmission_fragment.replace(
            'material.thickness = thickness;',
            'material.thickness = thickness*objectScale;',
          ),
        )
  }
  return m
}
export function finish() {
  const m = new T.MeshStandardMaterial({
    vertexColors: true,
    side: T.FrontSide,
  })
  m.onBeforeCompile = (s) => {
    // Interpolate inside the covered part of a multisampled edge pixel.
    // Sampling its center can extrapolate the normal beyond the silhouette.
    for (const stage of ['vertex', 'fragment']) {
      const name = 'normal_pars_' + stage
      const key = stage + 'Shader'
      s[key] = s[key].replace(
        '#include <' + name + '>',
        T.ShaderChunk[name].replace(
          'varying vec3 vNormal;',
          'centroid varying vec3 vNormal;',
        ),
      )
    }
    s.vertexShader =
      'attribute vec2 finish;varying vec2 mr;\n' +
      s.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nmr=finish;',
      )
    s.fragmentShader =
      'varying vec2 mr;\n' +
      s.fragmentShader
        .replace(
          '#include <metalnessmap_fragment>',
          'float metalnessFactor=mr.x;',
        )
        .replace(
          '#include <roughnessmap_fragment>',
          'float roughnessFactor=mr.y;',
        )
        .replace(
          '#include <opaque_fragment>',
          `
          // Diffuse studio wall reflected at grazing incidence. This also
          // bounds isolated dark samples at subpixel bevels.
          float grazing=1.-smoothstep(.105,.21,dot(normal,geometryViewDir));
          outgoingLight=mix(outgoingLight,max(outgoingLight,vec3(.56,.59,.64)),grazing);
          #include <opaque_fragment>`,
        )
  }
  return m
}
export function socket(lite) {
  return tint(
    turn(
      [
        [0, -0.65],
        [0.86, -0.54],
        [1.32, -0.33],
        [1.52, -0.14],
        [1.62, 0.025],
        [1.62, 0.28],
        [1.45, 0.39],
        [1.38, 0.4],
        [1.38, 0.76],
        [1.53, 0.82],
        [1.53, 1.19],
        [1.38, 1.32],
        [0.97, 1.32],
        [0, 1.32],
      ],
      lite ? 10 : 16,
    ),
    0x778696,
    0.87,
    0.23,
  )
}
