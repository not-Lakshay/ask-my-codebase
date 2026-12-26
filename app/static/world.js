// The dependency map as a small world: folders are islands, files are buildings, dependencies are arcs.
// A building is taller when more files use it, and wider when it holds more functions.
// Where things stand comes from DependencyMap (map.js), so this file only builds, lights and animates.

import * as T from './vendor/three.js'

const S = 0.1 // layout units to world units
const GROUND = 1.7 // height of the grass, where buildings stand
const STEP_DELAY = 260 // ms between one step of a change spreading and the next
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)')
const LIGHT = { // how each theme is lit: sky and its reflection, sun and its height, how dark shadows on water are, lit windows
  day: { sky: '#ffffff', ground: '#d9ccc0', fill: 2, sun: '#fff1d6', strength: 2.1, height: 1.25, shade: .16, lamps: 0 },
  sunset: { sky: '#fff0e0', ground: '#ffb48a', fill: 1.75, sun: '#ffd79a', strength: 2.5, height: .72, shade: .2, lamps: .75 },
  night: { sky: '#cdd6ff', ground: '#4a5480', fill: 1.7, sun: '#e3e6ff', strength: 1.9, height: 1.25, shade: .3, lamps: 1 },
}
const easeOut = t => 1 - (1 - t) ** 4
const easeInOut = t => t < .5 ? 8 * t ** 4 : 1 - (-2 * t + 2) ** 4 / 2
const clamp01 = t => Math.min(Math.max(t, 0), 1)
const random = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647 // the same world every time

export class World extends DependencyMap {
  start() {
    const renderer = this.renderer = new T.WebGLRenderer({ canvas: this.canvas, antialias: true }) // throws without WebGL
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = T.PCFShadowMap
    renderer.shadowMap.autoUpdate = false
    this.scene = new T.Scene()
    this.camera = new T.PerspectiveCamera(28, 1, 1, 3000)
    this.sky = new T.HemisphereLight()
    this.sun = new T.DirectionalLight()
    this.sun.castShadow = true
    this.sun.shadow.mapSize.set(2048, 2048)
    this.sun.shadow.bias = -.0006
    this.sun.shadow.normalBias = .05
    this.scene.add(this.sky, this.sun, this.sun.target)
    this.time = { value: 0 }
    this.night = { value: 0 }
    this.glint = { value: new T.Color() }
    this.glow = { value: new T.Color() }
    this.size = { value: new T.Vector2(1, 1) }
    this.flow = { value: 0 }
    this.grow = 1
    this.awakeUntil = 0
    this.inset = { left: 0, top: 0, bottom: 0 } // what the page covers
    this.idle = false // true on the start page: it turns slowly and cannot be dragged
    this.paused = false
    this.pointer = new T.Vector2()
    this.sway = new T.Vector2()
    this.labels = document.createElement('canvas')
    this.labels.className = 'labels'
    this.labels.setAttribute('aria-hidden', 'true')
    this.canvas.after(this.labels)
    this.ctx = this.labels.getContext('2d')
    this.controls = new T.OrbitControls(this.camera, this.canvas)
    Object.assign(this.controls, { enableDamping: true, dampingFactor: .09, maxPolarAngle: 1.32, minPolarAngle: .12, zoomToCursor: true, rotateSpeed: .7 })
    this.controls.addEventListener('change', () => this.wake(120))
    this.controls.addEventListener('start', () => { this.userMoved = true; this.flight = null })
    this.buildSea()
    this.paint()
    document.addEventListener('themechange', () => { this.colors = null; this.paint(); if (this.world) this.build(false) })
    new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; this.wake() }).observe(this.canvas)
    document.addEventListener('visibilitychange', () => this.wake())
    addEventListener('pointermove', e => { this.pointer.set(e.clientX / innerWidth - .5, e.clientY / innerHeight - .5) }, { passive: true })
    this.canvas.addEventListener('webglcontextrestored', () => { this.renderer.shadowMap.needsUpdate = true; this.wake() })
  }

  // ---- Data ----

  async setData(files, links) {
    const mine = this.version = (this.version ?? 0) + 1
    this.layout(files, links)
    this.clear()
    this.hovered = null
    this.userMoved = false
    while (this.energy > 0) { // settling hundreds of files takes a while, so other work gets a turn in between
      const until = performance.now() + 14
      while (this.energy > 0 && performance.now() < until) this.step()
      await new Promise(done => setTimeout(done))
      if (mine !== this.version) return
    }
    this.buildBridges()
    this.build(true)
    if (this.marks) this.mark(this.marks)
  }

  // ---- Colors and light ----

  paint() {
    const names = ['sea', 'sky', 'shore', 'sand', 'muted', 'road', 'town', 'ink', 'paper', 'focus', 'heat', 'cycle', ...Array.from({ length: 8 }, (_, i) => 'land' + i)]
    this.css = Object.fromEntries(names.map(n => [n, this.color(n)]))
    this.colors = Object.fromEntries(names.map(n => [n, new T.Color(this.css[n])]))
    const c = this.colors, light = this.light = LIGHT[document.documentElement.dataset.theme] ?? LIGHT.day
    this.night.value = light.lamps
    this.scene.background = c.sky
    this.scene.fog = new T.Fog(c.sky, 200, 600)
    this.sky.color.set(light.sky)
    this.sky.groundColor.set(light.ground)
    this.sky.intensity = light.fill
    this.sun.color.set(light.sun)
    this.sun.intensity = light.strength
    this.sea.material.color.copy(c.sea)
    this.glint.value.copy(c.shore)
    this.glow.value.copy(c.sky)
    this.seaShade.material.opacity = light.shade
  }

  buildSea() {
    const material = new T.MeshBasicMaterial()
    material.onBeforeCompile = shader => {
      Object.assign(shader.uniforms, { uTime: this.time, uGlint: this.glint, uGlow: this.glow, uSize: this.size })
      shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vSea;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSea = position.xy;')
      shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vSea; uniform float uTime; uniform vec3 uGlint, uGlow; uniform vec2 uSize;')
        .replace('#include <color_fragment>', `#include <color_fragment>
          float swell = sin(vSea.x * .55 + sin(vSea.y * .4 + uTime * .5) * 1.7) * sin(vSea.y * 1.5 + sin(vSea.x * .21) * 2. + uTime * .7);
          float blur = fwidth(swell) * 1.2;
          diffuseColor.rgb = mix(diffuseColor.rgb, uGlint, smoothstep(.94 - blur, .98 + blur, swell) * .4 * (1. - clamp(blur * 2.5, 0., 1.)));
          vec2 at = gl_FragCoord.xy / uSize; // the sky shines on the water, strongest at the top right
          diffuseColor.rgb = mix(diffuseColor.rgb, uGlow, smoothstep(1.25, .1, distance(at * vec2(1., .9), vec2(.85, 1.))) * .9);`)
    }
    this.sea = new T.Mesh(new T.CircleGeometry(1400, 48), material)
    this.seaShade = new T.Mesh(new T.CircleGeometry(300, 32), new T.ShadowMaterial())
    this.seaShade.receiveShadow = true
    this.seaShade.position.y = .02
    for (const m of [this.sea, this.seaShade]) { m.rotation.x = -Math.PI / 2; this.scene.add(m) }
  }

  // ---- Building the islands ----

  clear() {
    this.world?.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); if (o.isInstancedMesh) o.dispose() })
    this.world?.removeFromParent()
    this.world = this.walls = this.arcs = null
    this.renderer.shadowMap.needsUpdate = true
  }

  build(entering) {
    this.clear()
    this.world = new T.Group()
    this.scene.add(this.world)
    if (!this.nodes.length) return this.wake()
    // Everything is centred on the origin, which the camera turns around.
    const xs = this.nodes.map(n => n.x), ys = this.nodes.map(n => n.y)
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2
    this.radius = 6
    for (const n of this.nodes) {
      n.wx = (n.x - cx) * S; n.wz = (n.y - cy) * S
      n.wide = 1.4 + Math.min(Math.sqrt(n.symbols ?? 0), 8) * .19
      n.tall = 1.3 + Math.sqrt(n.users) * 1.45
      this.radius = Math.max(this.radius, Math.hypot(n.wx, n.wz) + 6.5)
    }
    for (const land of this.lands) this.buildLand(land, cx, cy)
    this.buildTowns()
    this.buildTrees()
    this.buildRoads()
    this.buildPins()
    this.placeSun()
    this.entered = entering && !REDUCED.matches ? performance.now() : -1e6
    this.tweens = null
    this.colorize(false)
    this.fit(false)
    this.wake(2600)
  }

  buildLand(land, cx, cy) {
    const color = this.colors[this.landOf(land.country)], spots = land.towns.map(n => [n.x - cx, n.y - cy])
    const bridges = land.bridges.map(([a, b]) => [a.x - cx, a.y - cy, b.x - cx, b.y - cy])
    const field = distances(spots, bridges)
    const layer = (reach, top, depth, tint, bevel) => {
      for (const shape of coast(field, reach)) {
        const flat = !depth
        const geometry = flat ? new T.ShapeGeometry(shape) : new T.ExtrudeGeometry(shape, { depth, curveSegments: 1, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 2 })
        geometry.rotateX(Math.PI / 2)
        const mesh = new T.Mesh(geometry, flat ? new T.MeshBasicMaterial({ color: tint, side: T.DoubleSide, transparent: true, opacity: .55 }) : new T.MeshLambertMaterial({ color: tint }))
        mesh.position.y = top - bevel
        mesh.receiveShadow = !flat
        mesh.castShadow = depth > .6
        this.world.add(mesh)
      }
    }
    layer(LAND + 26, .03, 0, this.colors.shore, 0)
    layer(LAND + 15, .05, 0, this.colors.shore, 0)
    layer(LAND + 5, .55, .5, this.colors.sand, .15)
    layer(LAND - 3, 1.25, 1, color.clone().multiplyScalar(.86), .2)
    layer(LAND - 15, GROUND, .7, color, .2)
  }

  buildTowns() {
    const count = this.nodes.length, material = new T.MeshLambertMaterial()
    material.onBeforeCompile = shader => { // windows, drawn by the graphics card; at night some are lit
      Object.assign(shader.uniforms, { uNight: this.night })
      shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWall; varying vec3 vSide; varying float vSeed;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vWall = position * vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
          vSide = normal; vSeed = instanceMatrix[3].x * 3.1 + instanceMatrix[3].z;`)
      shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vWall; varying vec3 vSide; varying float vSeed; uniform float uNight;')
        .replace('#include <emissivemap_fragment>', `
          vec2 grid = vec2((abs(vSide.x) > .5 ? vWall.z : vWall.x) / .62 + .5, vWall.y / .86), cell = fract(grid), soft = fwidth(grid);
          float pane = smoothstep(.25 - soft.x, .25 + soft.x, cell.x) * (1. - smoothstep(.75 - soft.x, .75 + soft.x, cell.x))
                     * smoothstep(.3 - soft.y, .3 + soft.y, cell.y) * (1. - smoothstep(.78 - soft.y, .78 + soft.y, cell.y))
                     * step(abs(vSide.y), .5) * (1. - smoothstep(.35, .9, max(soft.x, soft.y)));
          float lamp = step(.42, fract(sin(dot(floor(grid) + floor(vSeed * 7.) + vSide.xz * 3., vec2(12.98, 78.23))) * 43758.5));
          diffuseColor.rgb *= 1. - pane * mix(.42, .55, uNight);
          totalEmissiveRadiance += pane * lamp * uNight * vec3(1., .72, .32);`)
    }
    const box = new T.BoxGeometry(1, 1, 1).translate(0, .5, 0), cone = new T.ConeGeometry(.82, 1, 4, 1).rotateY(Math.PI / 4).translate(0, .5, 0)
    this.walls = new T.InstancedMesh(box, material, count)
    this.roofs = new T.InstancedMesh(cone, new T.MeshLambertMaterial({ flatShading: true }), count)
    for (const m of [this.walls, this.roofs]) { m.castShadow = m.receiveShadow = true; m.frustumCulled = false; this.world.add(m) }
    const chance = random(7)
    for (const n of this.nodes) n.turn = (chance() - .5) * .5
  }

  buildTrees() {
    const chance = random(11), spots = []
    for (const land of this.lands) for (const n of land.towns) for (let i = 0; i < 4 && spots.length < 700; i++) {
      const angle = chance() * 7, far = 1.6 + chance() * 1.5, x = n.wx + Math.cos(angle) * far, z = n.wz + Math.sin(angle) * far
      if (this.nodes.every(o => Math.hypot(o.wx - x, o.wz - z) > o.wide * .72 + .35)) spots.push([x, z, .5 + chance() * .55, land.country])
    }
    const trees = this.trees = new T.InstancedMesh(new T.ConeGeometry(.5, 1.7, 7).translate(0, .85, 0), new T.MeshLambertMaterial({ flatShading: true }), spots.length)
    const at = new T.Object3D(), leaf = new T.Color('#1d7a5a'), color = new T.Color()
    spots.forEach(([x, z, size, country], i) => {
      at.position.set(x, GROUND - .05, z); at.scale.setScalar(size); at.updateMatrix()
      trees.setMatrixAt(i, at.matrix)
      trees.setColorAt(i, color.copy(this.colors[this.landOf(country)]).multiplyScalar(.62).lerp(leaf, .45))
    })
    trees.castShadow = true
    this.world.add(trees)
  }

  curve({ source, target }) { // from the file that is used to the one that uses it: the way a change travels
    const top = n => new T.Vector3(n.wx, GROUND + n.tall + .7, n.wz), a = top(target), b = top(source), far = a.distanceTo(b)
    return new T.QuadraticBezierCurve3(a, a.clone().lerp(b, .5).setY(Math.max(a.y, b.y) + far * .3 + .6), b)
  }

  buildRoads() {
    const PIECES = 18, spot = [], along = [], phase = [], dashed = [], chance = random(5)
    for (const l of this.links) {
      const points = this.curve(l).getPoints(PIECES), p = chance()
      for (let i = 0; i < PIECES; i++) for (const k of [i, i + 1]) { spot.push(points[k].x, points[k].y, points[k].z); along.push(k / PIECES); phase.push(p); dashed.push(l.confirmed ? 0 : 1) }
    }
    const geometry = new T.BufferGeometry()
    for (const [name, list, size] of [['position', spot, 3], ['along', along, 1], ['phase', phase, 1], ['dashed', dashed, 1]]) geometry.setAttribute(name, new T.BufferAttribute(new Float32Array(list), size))
    this.roads = new T.LineSegments(geometry, new T.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: { color: { value: this.colors.road }, uTime: this.time, alpha: { value: .3 }, shown: { value: 1 } },
      vertexShader: 'attribute float along, phase, dashed; varying float a, p, d; void main() { a = along; p = phase; d = dashed; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
      fragmentShader: `uniform vec3 color; uniform float uTime, alpha, shown; varying float a, p, d;
        void main() {
          if (d > .5 && fract(a * 9.) > .55 || a > shown) discard;
          float pulse = smoothstep(.9, 1., fract(uTime * .16 + p - a * .5));
          gl_FragColor = vec4(color, alpha * (.55 + pulse * 1.6));
          #include <colorspace_fragment>
        }`,
    }))
    this.roads.frustumCulled = false
    this.world.add(this.roads)
  }

  buildPins() {
    const drop = new T.ConeGeometry(.5, 1.5, 16).rotateX(Math.PI).translate(0, .75, 0), ball = new T.SphereGeometry(.72, 20, 14).translate(0, 1.75, 0)
    this.pins = new T.InstancedMesh(T.mergeGeometries([drop, ball]), new T.MeshLambertMaterial(), 24)
    this.pins.castShadow = true
    this.pins.frustumCulled = false
    this.world.add(this.pins)
  }

  placeSun() {
    const r = Math.min(this.radius * 1.05, 190), shadow = this.sun.shadow.camera
    this.sun.position.set(-r * .95, r * this.light.height, r * .6)
    Object.assign(shadow, { left: -r, right: r, top: r, bottom: -r, near: 1, far: r * 4 })
    shadow.updateProjectionMatrix()
  }

  // ---- What stands out ----

  mark(marks) {
    this.marks = marks
    if (!this.walls) return
    this.colorize(true)
    this.buildArcs()
    this.wake(9000)
  }

  colorize(animated) { // every building fades to its new color, later the more steps away it is
    const { marks, colors } = this, now = performance.now(), still = !animated || REDUCED.matches
    const wait = m => m?.color === 'heat' ? Math.round((1 - m.strength) / .28 + 1) * STEP_DELAY : 0
    const pinned = marks ? this.nodes.filter(n => marks.get(n.path)?.color === 'focus').slice(0, 24) : []
    this.tweens = this.nodes.map((n, i) => {
      const m = marks?.get(n.path), wall = colors.town.clone(), roof = colors[this.landOf(n.country)].clone().multiplyScalar(.78)
      if (m) for (const c of [wall, roof]) c.lerp(colors[m.color], .25 + m.strength * .75)
      else if (marks) { wall.lerp(colors.muted, .72); roof.lerp(colors.muted, .72) }
      const before = this.shades?.[i] ?? { wall, roof }
      return { from: { wall: before.wall.clone(), roof: before.roof.clone() }, to: { wall, roof }, start: still ? -1e6 : now + wait(m), hop: !!m && !still }
    })
    this.shades = this.tweens.map(t => ({ wall: t.from.wall.clone(), roof: t.from.roof.clone() }))
    this.pinned = { nodes: pinned, start: still ? -1e6 : now }
    this.settled = false
    if (this.roads) this.roads.material.uniforms.alpha.value = (marks ? .07 : .3) * Math.min(1, (400 / this.links.length) ** .7) // many roads, each paler
  }

  buildArcs() { // the roads between marked files, thick, each growing from the changed file outwards
    if (this.arcs) { this.arcs.geometry.dispose(); this.arcs.material.dispose(); this.arcs.removeFromParent(); this.arcs = null }
    const { marks, hovered } = this
    if (!marks && !hovered) return
    const steps = m => m.color === 'heat' ? Math.round((1 - m.strength) / .28) + 1 : 0
    const lit = this.links.filter(l => {
      if (hovered) return l.source === hovered || l.target === hovered
      const a = marks.get(l.target.path), b = marks.get(l.source.path)
      return a && b && (a.color !== 'heat' && b.color !== 'heat' || steps(b) === steps(a) + 1) // only the way the change came
    }).slice(0, 260)
    if (!lit.length) return
    const parts = lit.map(l => {
      const tube = new T.TubeGeometry(this.curve(l), 22, .1, 5), n = tube.attributes.position.count, m = marks?.get(l.source.path)
      const color = hovered ? this.colors.road : this.colors[m.color], delay = hovered ? 0 : Math.max(steps(m) - 1, 0) * STEP_DELAY / 1000
      tube.setAttribute('tint', new T.BufferAttribute(new Float32Array(n * 3).map((_, i) => color.toArray()[i % 3]), 3))
      tube.setAttribute('delay', new T.BufferAttribute(new Float32Array(n).fill(delay), 1))
      return tube
    })
    this.arcs = new T.Mesh(T.mergeGeometries(parts), new T.ShaderMaterial({
      uniforms: { uFlow: this.flow, uTime: this.time },
      vertexShader: 'attribute vec3 tint; attribute float delay; varying vec3 c; varying float a, d; void main() { c = tint; a = uv.x; d = delay; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
      fragmentShader: `uniform float uFlow, uTime; varying vec3 c; varying float a, d;
        void main() {
          if (a > (uFlow - d) / .42) discard;
          gl_FragColor = vec4(mix(c, vec3(1.), smoothstep(.8, 1., fract(uTime * .45 - a)) * .55), 1.);
          #include <colorspace_fragment>
        }`,
    }))
    this.arcs.frustumCulled = false
    parts.forEach(p => p.dispose())
    this.world.add(this.arcs)
    this.arcsFrom = REDUCED.matches ? -1e6 : performance.now()
  }

  // ---- Camera ----

  resize() {
    const { clientWidth: w, clientHeight: h } = this.canvas
    if (!w || !h) return
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.sharpness ?? 2))
    this.renderer.setSize(w, h, false)
    this.renderer.getDrawingBufferSize(this.size.value)
    this.labels.width = w * devicePixelRatio
    this.labels.height = h * devicePixelRatio
    this.camera.aspect = w / h
    this.fit(false, !this.userMoved)
    this.renderNow() // at once, since changing the size of a canvas clears it
  }

  // Moves the camera so that everything fits in the part of the canvas that no panel covers.
  fit(fly = true, move = true) {
    const { clientWidth: w, clientHeight: h } = this.canvas, { camera } = this
    if (!w || !h) return
    const { left, top, bottom } = this.inset
    camera.setViewOffset(w, h, -left / 2, (bottom - top) / 2, w, h)
    if (!this.world || !this.nodes.length || !move) return
    const angle = this.idle ? .78 : .74, spin = this.idle ? this.spin ??= .5 : .35 // radians from straight up, and around
    const way = new T.Vector3(Math.sin(angle) * Math.sin(spin), Math.cos(angle), Math.sin(angle) * Math.cos(spin))
    const eye = camera.clone(), roomX = (w - left - (this.idle ? 20 : 40)) / w, roomY = (h - top - bottom - (this.idle || h < 320 ? 20 : 60)) / h, p = new T.Vector3()
    eye.clearViewOffset()
    let near = 12, far = 900
    for (let i = 0; i < 22; i++) {
      const distance = (near + far) / 2
      eye.position.copy(way).multiplyScalar(distance); eye.lookAt(0, 0, 0); eye.updateMatrixWorld()
      const fits = this.idle // it turns, so the whole circle has to fit
        ? Math.asin(Math.min(this.radius * .9 / distance, 1)) < Math.atan(Math.tan(camera.fov * Math.PI / 360) * Math.min(roomX * camera.aspect, roomY * 1.35))
        : this.nodes.every(n => [[0, 1, 0], [5.6, -1, 0], [-5.6, -1, 0], [0, -1, 5.6], [0, -1, -5.6]].every(([x, up, z]) => { p.set(n.wx + x, up > 0 ? GROUND + n.tall + 2 : 0, n.wz + z).project(eye); return Math.abs(p.x) < roomX && Math.abs(p.y) < roomY && p.z < 1 }))
      if (fits) far = distance; else near = distance
    }
    const to = way.multiplyScalar(far)
    this.controls.minDistance = 8
    this.controls.maxDistance = far * 2.5
    this.scene.fog.near = far + this.radius
    this.scene.fog.far = far * 2.2 + this.radius * 3 + 60
    camera.far = far * 6 + 600
    if (fly && !REDUCED.matches) this.flight = { from: camera.position.clone(), look: this.controls.target.clone(), to, start: performance.now() }
    else { camera.position.copy(to); this.controls.target.set(0, 0, 0); this.flight = null }
    camera.updateProjectionMatrix()
    this.wake(1200)
  }

  setIdle(idle) {
    this.idle = idle
    this.controls.enabled = !idle
    this.canvas.style.touchAction = idle ? 'auto' : 'none'
    this.hovered = null
  }

  // ---- Drawing ----

  draw() { this.wake() }

  wake(ms = 0) { // draws only while something moves, to save battery
    this.awakeUntil = Math.max(this.awakeUntil, performance.now() + ms)
    if (!this.ticking) { this.ticking = true; requestAnimationFrame(now => this.tick(now)) }
  }

  tick(now) {
    this.ticking = false
    if (!this.visible || document.hidden || this.canvas.hidden) return
    const spent = Math.min(now - (this.last ?? now), 60), moving = this.idle && !this.paused && !REDUCED.matches
    this.last = now
    this.time.value += spent / 1000
    this.watchSpeed(spent)
    if (moving && this.world) {
      this.spin = (this.spin ?? .5) + spent * .00005
      this.sway.lerp(this.pointer, .04)
      const { x, y, z } = this.camera.position, distance = Math.hypot(x, y, z), angle = .78 - this.sway.y * .16, spin = this.spin + this.sway.x * .3
      this.camera.position.set(Math.sin(angle) * Math.sin(spin), Math.cos(angle), Math.sin(angle) * Math.cos(spin)).multiplyScalar(distance)
      this.controls.target.set(0, 0, 0)
    }
    if (this.flight) {
      const t = clamp01((now - this.flight.start) / 900), k = easeInOut(t)
      this.camera.position.lerpVectors(this.flight.from, this.flight.to, k)
      this.controls.target.lerpVectors(this.flight.look, new T.Vector3(), k)
      if (t === 1) this.flight = null
    }
    if (this.idle || this.flight) this.camera.lookAt(this.controls.target)
    else this.controls.update()
    this.renderNow(now)
    if (moving || this.flight || now < this.awakeUntil) this.wake()
  }

  watchSpeed(spent) { // a slow device gets a less sharp picture instead of a slow one
    this.pace = (this.pace ?? 16) * .95 + spent * .05
    if (this.pace < 34 || this.sharpness === 1 || this.time.value < 3) return
    this.sharpness = 1
    this.pace = 16
    this.resize()
  }

  renderNow(now = performance.now()) {
    if (this.world && this.walls) this.place(now)
    this.flow.value = (now - (this.arcsFrom ?? 0)) / 1000
    this.renderer.render(this.scene, this.camera)
    this.drawLabels()
  }

  place(now) { // where each building is in its entrance, its change of color and its hop
    const age = now - this.entered
    if (this.settled) return
    const at = this.dummy ??= new T.Object3D()
    let busy = 0
    this.nodes.forEach((n, i) => {
      const up = easeOut(clamp01((age - Math.hypot(n.wx, n.wz) / this.radius * 650) / 800)), t = this.tweens[i], k = clamp01((now - t.start) / 420), shade = this.shades[i]
      busy = Math.max(busy, t.start + 700)
      for (const part of ['wall', 'roof']) shade[part].copy(t.from[part]).lerp(t.to[part], easeOut(k))
      const hop = t.hop && k > 0 && k < 1 ? Math.sin(k * Math.PI) * .22 : 0, tall = n.tall * (.02 + .98 * up) * (1 + hop)
      at.rotation.set(0, n.turn, 0)
      at.position.set(n.wx, GROUND - .1, n.wz); at.scale.set(n.wide, tall, n.wide); at.updateMatrix()
      this.walls.setMatrixAt(i, at.matrix); this.walls.setColorAt(i, shade.wall)
      at.position.y += tall; at.scale.set(n.wide, .95 * up + .01, n.wide); at.updateMatrix()
      this.roofs.setMatrixAt(i, at.matrix); this.roofs.setColorAt(i, shade.roof)
    })
    for (let i = 0; i < 24; i++) {
      const n = this.pinned.nodes[i], t = easeOut(clamp01((now - this.pinned.start - i * 30) / 500))
      at.rotation.set(0, 0, 0)
      if (n) { at.position.set(n.wx, GROUND + n.tall + 1.1 + (1 - t) * 7, n.wz); at.scale.setScalar(.35 + t * .65) } else at.scale.setScalar(0)
      if (n && !t) at.scale.setScalar(0)
      at.updateMatrix()
      this.pins.setMatrixAt(i, at.matrix); this.pins.setColorAt(i, this.colors.focus)
    }
    this.roads.material.uniforms.shown.value = clamp01((age - 900) / 700)
    this.trees.scale.y = easeOut(clamp01((age - 500) / 700)) || .001
    this.trees.position.y = GROUND * (1 - this.trees.scale.y)
    for (const m of [this.walls, this.roofs, this.pins]) { m.instanceMatrix.needsUpdate = true; m.instanceColor.needsUpdate = true }
    this.renderer.shadowMap.needsUpdate = true
    this.walls.boundingSphere = this.roofs.boundingSphere = null
    this.settled = age > 1700 && now > Math.max(busy, this.pinned.start + 1300)
  }

  screen(n, y) {
    const { clientWidth: w, clientHeight: h } = this.canvas, p = (this.probe ??= new T.Vector3()).set(n.wx, y, n.wz).project(this.camera)
    return [(p.x + 1) / 2 * w, (1 - p.y) / 2 * h, p.z]
  }

  drawLabels() {
    const { ctx, marks, hovered } = this, { clientWidth: w, clientHeight: h } = this.canvas
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0)
    ctx.clearRect(0, 0, w, h)
    if (!this.world || !this.nodes[0] || this.nodes[0].wx === undefined) return
    const age = performance.now() - this.entered
    ctx.globalAlpha = clamp01((age - 1100) / 400)
    if (!ctx.globalAlpha) return
    ctx.textAlign = 'center'
    ctx.lineJoin = 'round'
    const placed = [], write = (text, x, y, size, weight, front, back) => {
      ctx.font = `${weight} ${size}px "Mona Sans", system-ui, sans-serif`
      const half = ctx.measureText(text).width / 2 + 5, box = [x - half, y - size - 1, x + half, y + 5]
      if (x < 0 || x > w || placed.some(p => box[0] < p[2] && box[2] > p[0] && box[1] < p[3] && box[3] > p[1])) return
      placed.push(box)
      if (back) { ctx.fillStyle = back; ctx.beginPath(); ctx.roundRect(box[0] - 2, box[1] - 2, half * 2 + 4, size + 10, 7); ctx.fill() }
      else { ctx.lineWidth = 4; ctx.strokeStyle = this.css.sea; ctx.strokeText(text, x, y) }
      ctx.fillStyle = front
      ctx.fillText(text, x, y)
    }
    const near = hovered && new Set([hovered, ...this.links.flatMap(l => l.source === hovered ? [l.target] : l.target === hovered ? [l.source] : [])])
    const rank = n => (n === hovered ? 1e6 : 0) + (marks?.has(n.path) ? 1e4 * marks.get(n.path).strength + (marks.get(n.path).color === 'focus' ? 1e5 : 0) : 0) + n.radius
    const pinned = new Set(this.pinned.nodes), limit = this.idle ? 7 : this.quiet ? 0 : 38
    for (const n of this.nodes.toSorted((a, b) => rank(b) - rank(a))) {
      if (placed.length >= limit) break
      if (near ? !near.has(n) : marks && !marks.has(n.path)) continue
      if (this.idle && !marks) continue
      const [x, y, z] = this.screen(n, GROUND + n.tall + (pinned.has(n) ? 4.1 : 1.3))
      if (z > 1) continue
      const m = marks?.get(n.path), strong = n === hovered || m?.color === 'focus'
      write(n === hovered ? n.path : n.label, x, y - 4, strong ? 14 : 12.5, strong ? 700 : 600, strong ? this.css.paper : this.css.ink, strong ? (m ? this.css[m.color] : this.css.ink) : this.css.paper)
    }
    if (this.lands.length > 1 && !this.idle && h > 320) for (const { name, towns } of this.lands) { // at sea, as near to the viewer as there is open water
      const eye = Math.atan2(this.camera.position.x - this.controls.target.x, this.camera.position.z - this.controls.target.z)
      for (const turn of [0, .6, -.6, 1.2, -1.2, 2, -2, 3.14]) {
        const dx = Math.sin(eye + turn), dz = Math.cos(eye + turn), tip = towns.reduce((a, b) => b.wx * dx + b.wz * dz > a.wx * dx + a.wz * dz ? b : a)
        const spot = { wx: tip.wx + dx * 6.4, wz: tip.wz + dz * 6.4 }
        if (this.nodes.some(n => Math.hypot(n.wx - spot.wx, n.wz - spot.wz) < 5.4)) continue
        const [x, y, z] = this.screen(spot, 0)
        if (z < 1) write(name, x, y + 6, 18, 800, this.css.ink, null)
        break
      }
    }
    ctx.globalAlpha = 1
  }

  // ---- Pointer ----

  nodeAt(e) {
    if (!this.walls) return null
    const { clientWidth: w, clientHeight: h } = this.canvas
    const ray = this.ray ??= new T.Raycaster()
    ray.setFromCamera(new T.Vector2(e.offsetX / w * 2 - 1, 1 - e.offsetY / h * 2), this.camera)
    const hit = ray.intersectObjects([this.walls, this.roofs])[0]
    if (hit) return this.nodes[hit.instanceId]
    let best = null, distance = 16 // small buildings are hard to hit, so close is enough
    for (const n of this.nodes) {
      const [x, y] = this.screen(n, GROUND + n.tall / 2), d = Math.hypot(x - e.offsetX, y - e.offsetY)
      if (d < distance) [best, distance] = [n, d]
    }
    return best
  }

  listen() {
    let down = null
    this.canvas.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; this.dragging = true })
    addEventListener('pointerup', () => { this.dragging = false })
    this.canvas.addEventListener('pointermove', e => {
      if (this.idle || this.dragging || e.pointerType === 'touch') return
      const over = this.nodeAt(e)
      if (over === this.hovered) return
      this.hovered = over
      this.canvas.style.cursor = over ? 'pointer' : 'grab'
      this.buildArcs()
      this.wake(over ? 2500 : 300)
    })
    this.canvas.addEventListener('pointerleave', () => { if (this.hovered) { this.hovered = null; this.buildArcs(); this.wake() } })
    this.canvas.addEventListener('pointerup', e => {
      if (!down || this.idle || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return
      this.hovered = null
      this.onSelect(this.nodeAt(e)?.path ?? null)
    })
  }
}

const SOFT = 9 // how far bays are rounded off

// How near each point of a grid is to a town or a bridge. All layers of one island share it.
function distances(towns, bridges) {
  const xs = towns.map(t => t[0]), ys = towns.map(t => t[1]), edge = LAND + 56
  const x0 = Math.min(...xs) - edge, y0 = Math.min(...ys) - edge, wide = Math.max(...xs) + edge - x0, high = Math.max(...ys) + edge - y0
  const cell = Math.max(7, Math.sqrt(wide * high / 7000)), columns = Math.ceil(wide / cell) + 1, rows = Math.ceil(high / cell) + 1
  const grid = new Float32Array(columns * rows)
  const alone = towns.filter(([x, y]) => !bridges.some(b => b[0] === x && b[1] === y || b[2] === x && b[3] === y)).map(([x, y]) => [x, y, x, y])
  for (const [ax, ay, bx, by] of [...bridges, ...alone]) {
    const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy
    for (let j = 0; j < rows; j++) for (let i = 0; i < columns; i++) {
      const x = x0 + i * cell - ax, y = y0 + j * cell - ay, t = length && clamp01((x * dx + y * dy) / length)
      grid[j * columns + i] += Math.exp(-Math.hypot(x - dx * t, y - dy * t) / SOFT)
    }
  }
  return { grid, columns, rows, cell, x0, y0 }
}

// The outline of an island: every point within reach of a town or a bridge. It walks along the border between
// land and sea (marching squares). Returns shapes, with holes where there are lakes.
function coast({ grid, columns, rows, cell, x0, y0 }, reach) {
  const level = Math.exp(-reach / SOFT), value = (i, j) => Math.log(grid[j * columns + i] / level + 1e-9) // above 0 is land
  const next = new Map(), spot = new Map()
  const cross = (i, j, k, l) => { // the point on a grid line where land meets sea
    const key = `${Math.min(i, k)},${Math.min(j, l)},${i === k ? 1 : 0}`
    if (!spot.has(key)) { const a = value(i, j), t = a / (a - value(k, l)); spot.set(key, new T.Vector2((x0 + (i + (k - i) * t) * cell) * S, (y0 + (j + (l - j) * t) * cell) * S)) }
    return key
  }
  for (let j = 0; j < rows - 1; j++) for (let i = 0; i < columns - 1; i++) {
    const corners = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]], land = corners.map(c => value(...c) > 0), out = [], back = []
    for (let k = 0; k < 4; k++) if (land[k] !== land[(k + 1) % 4]) (land[k] ? out : back).push([k, cross(...corners[k], ...corners[(k + 1) % 4])])
    for (const [k, key] of out) next.set(key, (back.find(b => b[0] > k) ?? back[0])[1]) // to where land starts again
  }
  const loops = []
  while (next.size) {
    const loop = [], first = next.keys().next().value
    for (let key = first; next.has(key);) { loop.push(spot.get(key)); const to = next.get(key); next.delete(key); key = to }
    if (loop.length > 5) loops.push(loop)
  }
  const area = loop => loop.reduce((sum, p, i) => { const q = loop[(i + 1) % loop.length]; return sum + p.x * q.y - q.x * p.y }, 0) / 2
  const sized = loops.map(points => ({ points, area: area(points) })).sort((a, b) => Math.abs(b.area) - Math.abs(a.area))
  if (!sized.length) return []
  const side = Math.sign(sized[0].area), outer = sized.filter(l => Math.sign(l.area) === side).map(l => ({ ...l, shape: new T.Shape(l.points) }))
  const inside = (p, loop) => loop.reduce((is, a, i) => { const b = loop[(i + 1) % loop.length]; return a.y > p.y !== b.y > p.y && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x ? !is : is }, false)
  for (const lake of sized) if (Math.sign(lake.area) !== side && Math.abs(lake.area) > 4) outer.findLast(o => inside(lake.points[0], o.points))?.shape.holes.push(new T.Path(lake.points))
  return outer.map(o => o.shape)
}
