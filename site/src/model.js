import * as T from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import {
  frame,
  coupling,
  prism,
  socket,
  tint,
  finish,
  glass,
  softboxes,
} from './optics.js'
export const V = (...v) => new T.Vector3(...v)
const box = (a, b, c, r = 0.025) => new RoundedBoxGeometry(a, b, c, 1, r)
export function studio(canvas, gl, lite) {
  const renderer = new T.WebGLRenderer({
    canvas,
    context: gl,
    alpha: true,
    antialias: true,
  })
  renderer.toneMapping = T.NeutralToneMapping
  renderer.setClearColor(0xeaecef, 0)
  renderer.autoClear = false
  renderer.info.autoReset = false
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = T.PCFSoftShadowMap
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(32, 1, 0.1, 1500)
  scene.environment = softboxes(renderer)
  scene.environmentIntensity = 0.89
  renderer.transmissionResolutionScale = lite ? 0.64 : 0.84
  const key = new T.DirectionalLight(0xfff9eb, 1.76)
  key.position.set(-4, 9, 5)
  key.castShadow = true
  key.shadow.mapSize.setScalar(lite ? 1024 : 2048)
  Object.assign(key.shadow.camera, {
    left: -11,
    right: 11,
    top: 11,
    bottom: -11,
    near: 0.2,
    far: 32,
  })
  key.shadow.camera.updateProjectionMatrix()
  key.shadow.bias = -0.00032
  key.shadow.normalBias = 0.014
  key.shadow.radius = 3
  scene.add(key)
  const rim = new T.DirectionalLight(0xdeecff, 2.13)
  rim.position.set(3, 4, -5)
  scene.add(rim)
  // Feather ground shadows before the edge of each composition.
  const moving = { value: false }
  const boundary = { value: new T.Vector4() }
  const feather = `uniform vec4 bounds;
 float falloff(){
   vec2 uv=(gl_FragCoord.xy-bounds.xy)/bounds.zw;
   vec2 edge=smoothstep(vec2(0.),vec2(.115),min(uv,1.-uv));
   return edge.x*edge.y;
 }
 `
  const ground = new T.Mesh(
    new T.PlaneGeometry(35, 35).rotateX(-Math.PI / 2),
    new T.ShadowMaterial({
      opacity: 0.148,
      color: 0x233046,
      depthWrite: false,
    }),
  )
  // Integrate neighboring shadow-map comparisons over the area of the key light.
  ground.material.onBeforeCompile = (s) => {
    s.uniforms.bounds = boundary
    s.uniforms.moving = moving
    s.fragmentShader =
      feather +
      s.fragmentShader.replace('opacity *', 'opacity * falloff() *').replace(
        '#include <shadowmask_pars_fragment>',
        `
     uniform bool moving;
     float getShadowMask(){
       #if NUM_DIR_LIGHT_SHADOWS > 0
        float shade=0.;
        vec4 center=vDirectionalShadowCoord[0];
        if(center.x<.01||center.y<.01||center.x>.99||center.y>.99)return 1.;
        vec2 xy=vec2(1.,0.);
        int steps=moving?8:32;
        for(int i=0;i<steps;i++){
          xy=mat2(-.737,-.676,.676,-.737)*xy;
          vec2 uv=center.xy+.007*sqrt((float(i)+.5)/float(steps))*xy;
          shade+=texture2DCompare(directionalShadowMap[0],uv,center.z-.001);
        }
        return shade/float(steps);
       #else
        return 1.;
       #endif
     }`,
      )
  }
  ground.receiveShadow = true
  ground.renderOrder = -4
  scene.add(ground)
  const packs = []
  function batch(g, m, casts = true, capacity = 96) {
    const o = new T.InstancedMesh(g, m, capacity)
    o.frustumCulled = false
    o.castShadow = casts
    o.receiveShadow = casts
    o.instanceMatrix.setUsage(T.DynamicDrawUsage)
    scene.add(o)
    packs.push(o)
    return o
  }
  const forms = [frame(false), coupling(lite), prism()].map((geo, i) => {
    const m = i === 2 ? glass() : finish()
    return batch(geo, m)
  })
  // Small couplings omit the secondary groove.
  const small = [
    batch(frame(true), forms[0].material),
    batch(coupling(true, true), forms[1].material),
    forms[2],
  ]
  // Per-instance retirement opacity keeps arrivals independent from departures.
  const retiring = small.map((o, i) => {
    const mat = finish()
    if (i === 2) mat.color.set(0x569b95)
    mat.transparent = true
    mat.depthWrite = false
    mat.forceSinglePass = true
    const base = mat.onBeforeCompile
    mat.onBeforeCompile = (s) => {
      base(s)
      s.vertexShader =
        'varying float remaining;\n' +
        s.vertexShader.replace(
          '#include <color_vertex>',
          'vColor.rgb=color.rgb;remaining=instanceColor.r;',
        )
      s.fragmentShader =
        'varying float remaining;\n' +
        s.fragmentShader.replace(
          '#include <opaque_fragment>',
          'diffuseColor.a*=remaining;\n#include <opaque_fragment>',
        )
    }
    return batch(o.geometry, mat, false)
  })
  const collars = batch(socket(lite), finish(), false, 252)
  // Screen-space refraction otherwise samples the foreground fittings as
  // background, projecting them a second time inside the glass. Render
  // these opaque, depth-writing fittings after the transmission pass.
  collars.material.transparent = true
  collars.material.blending = T.NoBlending
  const cue = batch(
    new T.TorusGeometry(0.604, 0.012, 10, 112).rotateX(Math.PI / 2),
    new T.MeshStandardMaterial({
      color: 0x70abff,
      emissive: 0x0866ff,
      emissiveIntensity: 1.35,
      metalness: 0.27,
      roughness: 0.19,
    }),
    false,
  )
  const task = batch(
    new T.IcosahedronGeometry(0.145, 2),
    new T.MeshStandardMaterial({
      color: 0x188aff,
      emissive: 0x0a66ff,
      emissiveIntensity: 1.25,
    }),
    false,
  )

  const ao = batch(
    new T.PlaneGeometry().rotateX(-Math.PI / 2),
    new T.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader:
        'varying vec2 u;varying float alpha;void main(){alpha=instanceColor.r;u=uv;gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);}',
      uniforms: { bounds: boundary },
      fragmentShader:
        feather +
        'varying vec2 u;varying float alpha;void main(){vec2 p=(u-.5)*2.;gl_FragColor=vec4(.035,.065,.088,alpha*falloff()*exp(-dot(p,p)*5.)*(1.-smoothstep(.84,1.,length(p))));}',
    }),
    false,
  )
  ao.renderOrder = -3
  // Scale the thickness on the instance, sharing the exact medium with the prisms.
  const folio = batch(
    new RoundedBoxGeometry(4.65, 1.17, 3.08, 3, 0.106),
    forms[2].material,
    false,
  )
  const trim = batch(
    mergeGeometries([
      tint(box(4.6, 0.021, 0.046, 0.009), 0x335865, 0.7, 0.26),
      tint(
        box(0.47, 0.057, 0.105, 0.015).translate(-1.59, 0.025, 0.015),
        0x0a66ff,
        0.45,
        0.26,
      ),
    ]),
    finish(),
  )
  const spine = batch(
    box(0.36, 3.78, 0.38, 0.067),
    new T.MeshStandardMaterial({
      color: 0x384150,
      metalness: 0.64,
      roughness: 0.26,
    }),
  )
  const tube = new T.CylinderGeometry(1, 1, 1, lite ? 16 : 24, 1, false)
  const phases = new T.InstancedBufferAttribute(new Float32Array(126), 1)
  tube.setAttribute('phase', phases)
  const wire = new T.MeshStandardMaterial({
    color: 0x77889e,
    metalness: 0.82,
    roughness: 0.28,
  })
  wire.transparent = true
  wire.blending = T.NoBlending
  wire.onBeforeCompile = (s) => {
    s.vertexShader =
      'attribute float phase; varying float offset;\n' +
      s.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\noffset=phase-uv.y;',
      )
    s.fragmentShader =
      'varying float offset;\n' +
      s.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `
      float pulse=exp(-offset*offset*144.);
      totalEmissiveRadiance=vec3(.06,.38,1.)*pulse*2.7+vec3(2.)*pulse*pulse;
      #include <emissivemap_fragment>`,
      )
  }
  const pipes = batch(tube, wire, true, 126)
  pipes.renderOrder = 2
  const up = V(0, 1, 0)
  function pipe(a, b, r, phase = -6) {
    const dir = b.clone().sub(a)
    const length = dir.length()
    if (r < 0.001 || length < 0.005) return
    const q = new T.Quaternion().setFromUnitVectors(up, dir.normalize())
    const center = a.clone().lerp(b, 0.5)
    phases.setX(pipes.count, phase)
    phases.needsUpdate = true
    pipes.setMatrixAt(
      pipes.count++,
      new T.Matrix4().compose(
        center,
        q,
        V(r, Math.max(length - r, length * 0.5), r),
      ),
    )
    const size = V(r, r, r)
    collars.setMatrixAt(collars.count++, new T.Matrix4().compose(a, q, size))
    const end = new T.Quaternion().setFromUnitVectors(up, dir.negate())
    collars.setMatrixAt(collars.count++, new T.Matrix4().compose(b, end, size))
  }
  // Prepare the actual instance-color shader variants before the first press.
  for (const mesh of new Set([...forms, ...small, ...retiring, ao]))
    mesh.setColorAt(0, new T.Color())
  function reset(preview, archive) {
    key.position.set(archive ? -0.6 : -4, 9, archive ? 2.5 : 5)
    for (const mesh of packs) mesh.count = 0
    moving.value = preview
    const size = preview ? 768 : lite ? 1024 : 2048
    if (key.shadow.mapSize.x !== size) {
      key.shadow.mapSize.setScalar(size)
      key.shadow.map?.setSize(size, size)
    }
  }
  function render() {
    for (const mesh of packs) {
      mesh.visible = mesh.count > 0
      mesh.instanceMatrix.needsUpdate = true
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    }
    renderer.render(scene, camera)
  }
  return {
    renderer,
    scene,
    boundary,
    camera,
    reset,
    render,
    forms,
    small,
    collars,
    cue,
    task,
    retiring,
    ao,
    pipe,
    folio,
    trim,
    spine,
  }
}
