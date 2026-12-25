// The dependency map, drawn on a canvas like an atlas: folders are countries, files are towns and
// dependencies are roads. Files push each other apart, dependencies pull like springs, files of one
// country stay together, and countries keep their distance.

const MAX_FILES = 600 // every file pushes every other one, so the work grows with the square of this
const COUNTRIES = 10 // folders are split more finely until there would be more than this
const LAND = 38 // how far land reaches around a town
const STILL = matchMedia('(prefers-reduced-motion: reduce)').matches

class DependencyMap {
  constructor(canvas, onSelect = null) { // without onSelect it is a small picture that cannot be used
    this.canvas = canvas
    this.onSelect = onSelect
    this.nodes = []
    this.links = []
    this.view = { x: 0, y: 0, scale: 1 }
    this.marks = null // Map of path -> { color, strength }; everything else fades
    this.energy = 0
    this.userMoved = false
    this.tint = 0
    this.left = 0 // width covered by the panel, which fit() keeps clear
    this.start()
    new ResizeObserver(() => this.resize()).observe(canvas)
    document.fonts.ready.then(() => this.draw())
    if (onSelect) this.listen()
  }

  start() {
    this.ctx = this.canvas.getContext('2d')
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { this.colors = null; this.draw() })
  }

  // Turns files and links into nodes with a starting place; step() then moves them until they settle.
  layout(files, links) {
    const used = new Map(files.map(f => [f.id, 0])), degree = new Map(used)
    links = links.filter(l => used.has(l.source) && used.has(l.target))
    for (const l of links) {
      used.set(l.target, used.get(l.target) + 1)
      for (const end of [l.source, l.target]) degree.set(end, degree.get(end) + 1)
    }
    files = files.toSorted((a, b) => degree.get(b.id) - degree.get(a.id)).slice(0, this.onSelect ? MAX_FILES : 120)
    const old = new Map(this.nodes.map(n => [n.path, n])), countryOf = countries(files)
    const folders = [...new Set(files.map(f => countryOf(f.path)))], sizes = Object.groupBy(files, f => countryOf(f.path))
    folders.sort((a, b) => sizes[b].length - sizes[a].length || (a < b ? -1 : 1))
    const sameName = Object.groupBy(files, f => f.path.split('/').pop())
    this.nodes = files.map((f, i) => {
      const country = folders.indexOf(countryOf(f.path)), angle = country / folders.length * 2 * Math.PI, before = old.get(f.path)
      return {
        ...f, folder: folders[country], country, degree: degree.get(f.id),
        label: f.path.split('/').slice(sameName[f.path.split('/').pop()].length > 1 ? -2 : -1).join('/'),
        users: used.get(f.id), radius: 4 + Math.sqrt(used.get(f.id)) * 1.8, vx: 0, vy: 0,
        x: before?.x ?? Math.cos(angle) * 260 + Math.cos(i * 2.4) * 40,
        y: before?.y ?? Math.sin(angle) * 260 + Math.sin(i * 2.4) * 40,
      }
    })
    const byId = new Map(this.nodes.map(n => [n.id, n]))
    this.links = links.map(l => ({ ...l, source: byId.get(l.source), target: byId.get(l.target) })).filter(l => l.source && l.target)
    this.energy = 1
  }

  setData(files, links) {
    this.layout(files, links)
    this.userMoved = false
    if (STILL || !this.onSelect) while (this.energy > 0) this.step()
    this.buildBridges()
    this.fit()
    this.run()
  }

  step() {
    const { nodes, links, energy } = this, folders = {}
    for (const n of nodes) {
      const f = folders[n.folder] ??= { x: 0, y: 0, count: 0 }
      f.x += n.x; f.y += n.y; f.count++
    }
    const centres = Object.values(folders)
    for (const f of centres) { f.x /= f.count; f.y /= f.count; f.reach = Math.sqrt(f.count) * 40; f.vx = f.vy = 0 }
    for (const a of centres) for (const b of centres) {
      const dx = a.x - b.x || .1, dy = a.y - b.y || .1, d = Math.hypot(dx, dy), overlap = a.reach + b.reach + 70 - d
      if (a !== b && overlap > 0) { a.vx += dx / d * overlap * .05 * energy; a.vy += dy / d * overlap * .05 * energy }
    }
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i], f = folders[a.folder]
      a.vx += f.vx + ((f.x - a.x) * .05 - a.x * .012) * energy
      a.vy += f.vy + ((f.y - a.y) * .05 - a.y * .012) * energy
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j], dx = a.x - b.x || .1, dy = a.y - b.y || .1
        const push = 1500 * energy / Math.max(dx * dx + dy * dy, 60), d = Math.hypot(dx, dy)
        a.vx += dx / d * push; a.vy += dy / d * push
        b.vx -= dx / d * push; b.vy -= dy / d * push
      }
    }
    for (const { source: a, target: b } of links) {
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1
      const pull = (d - 70) * .12 * energy / Math.sqrt(Math.max(a.degree, b.degree))
      a.vx += dx / d * pull; a.vy += dy / d * pull
      b.vx -= dx / d * pull; b.vy -= dy / d * pull
    }
    for (const n of nodes) {
      if (n === this.dragged) continue
      n.x += n.vx *= .6
      n.y += n.vy *= .6
    }
    this.energy = energy < .02 ? 0 : energy * .985
  }

  run() {
    if (this.running) return
    this.running = true
    const frame = () => {
      if (this.energy > 0) { for (let i = 0; i < 2; i++) this.step(); this.buildBridges() }
      if (!this.userMoved) this.fit(false)
      this.draw()
      if (this.energy > 0) requestAnimationFrame(frame)
      else this.running = false
    }
    requestAnimationFrame(frame)
  }

  // Land joins each town to the nearest one already on its island: a minimum spanning tree per country.
  buildBridges() {
    this.lands = Object.values(Object.groupBy(this.nodes, n => n.country)).map(towns => {
      const bridges = [], left = new Set(towns.slice(1)), nearest = new Map(towns.map(t => [t, [towns[0], Math.hypot(t.x - towns[0].x, t.y - towns[0].y)]]))
      while (left.size) {
        const next = [...left].reduce((a, b) => nearest.get(b)[1] < nearest.get(a)[1] ? b : a), [from, distance] = nearest.get(next)
        if (distance < 260) bridges.push([from, next]) // farther than that, it becomes an island of its own
        left.delete(next)
        for (const t of left) { const d = Math.hypot(t.x - next.x, t.y - next.y); if (d < nearest.get(t)[1]) nearest.set(t, [next, d]) }
      }
      return { country: towns[0].country, name: towns[0].folder.split('/').pop() || 'top level', towns, bridges }
    })
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.canvas
    this.canvas.width = w * devicePixelRatio
    this.canvas.height = h * devicePixelRatio
    if (!this.userMoved) this.fit(false)
    this.draw()
  }

  fit(draw = true) {
    if (!this.nodes.length) return this.draw()
    const { clientWidth: w, clientHeight: h } = this.canvas, xs = this.nodes.map(n => n.x), ys = this.nodes.map(n => n.y)
    const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
    const room = this.onSelect ? 150 : 24, land = LAND * 2, free = w - this.left
    const scale = Math.max(Math.min((free - room) / (right - left + land), (h - room) / (bottom - top + land), 2.8), .05)
    this.view = { scale, x: this.left + free / 2 - (left + right) / 2 * scale, y: h / 2 - (top + bottom) / 2 * scale }
    if (draw) this.draw()
  }

  mark(marks) { this.marks = marks; this.draw() }

  color(name) { // canvas cannot read CSS variables that use light-dark(), so let the browser work them out
    this.canvas.style.color = `var(--${name})`
    return getComputedStyle(this.canvas).color
  }

  landOf(country) { return 'land' + (country + this.tint) % 8 } // projects start at different colors

  landColor(country, colors) { // paler while something is marked, so that the marks stand out
    const color = colors[this.landOf(country)]
    return this.marks ? `color-mix(in srgb, ${color} 42%, ${colors.muted})` : color
  }

  drawGrid(w, h, colors) {
    const { ctx, view } = this, gap = 130 * Math.max(view.scale, .6)
    ctx.strokeStyle = colors.shore
    ctx.globalAlpha = .55
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let x = (view.x % gap + gap) % gap; x < w; x += gap) { ctx.moveTo(x, 0); ctx.lineTo(x, h) }
    for (let y = (view.y % gap + gap) % gap; y < h; y += gap) { ctx.moveTo(0, y); ctx.lineTo(w, y) }
    ctx.stroke()
    ctx.globalAlpha = 1
  }

  drawLand(at, colors) {
    const { ctx, view } = this, reach = Math.max(LAND * view.scale, 9)
    ctx.lineCap = 'round'
    const shape = ({ towns, bridges }, color, grow, down) => {
      ctx.fillStyle = ctx.strokeStyle = color
      ctx.lineWidth = (reach + grow) * 2
      ctx.beginPath()
      for (const t of towns) { const [x, y] = at(t); ctx.moveTo(x, y + down); ctx.arc(x, y + down, reach + grow, 0, 7) }
      ctx.fill()
      ctx.beginPath()
      for (const [a, b] of bridges) { const [x, y] = at(a), [x2, y2] = at(b); ctx.moveTo(x, y + down); ctx.lineTo(x2, y2 + down) }
      ctx.stroke()
    }
    const thick = Math.min(8 * view.scale, 9)
    for (const land of this.lands) shape(land, colors.shore, 12 * view.scale, thick)
    for (const land of this.lands) {
      const color = this.landColor(land.country, colors)
      shape(land, `color-mix(in srgb, ${color} 72%, ${colors.outline})`, 0, thick)
      shape(land, color, 0, 0)
    }
    ctx.lineCap = 'butt'
    if (!this.onSelect || this.lands.length < 2) return
    ctx.textAlign = 'center'
    ctx.fillStyle = colors.ink
    ctx.globalAlpha = .7
    const size = Math.min(Math.max(reach * .42, 12), 24)
    ctx.font = `800 ${size}px "Mona Sans", system-ui, sans-serif`
    ctx.letterSpacing = size * .06 + 'px'
    for (const { name, towns } of this.lands) { // on the strip of land above the northernmost town
      const [x, y] = at(towns.reduce((a, b) => b.y < a.y ? b : a))
      ctx.fillText(name, x, y - reach * .5)
    }
    ctx.letterSpacing = '0px'
    ctx.globalAlpha = 1
  }

  draw() {
    const { ctx, view, marks } = this, { clientWidth: w, clientHeight: h } = this.canvas
    if (!w || !this.lands) return
    const names = ['shore', 'muted', 'road', 'town', 'outline', 'ink', 'focus', 'heat', 'cycle', ...Array.from({ length: 8 }, (_, i) => 'land' + i)]
    const colors = this.colors ??= Object.fromEntries(names.map(n => [n, this.color(n)]))
    const at = n => [n.x * view.scale + view.x, n.y * view.scale + view.y]
    const near = this.hovered && new Set([this.hovered, ...this.links.flatMap(l => l.source === this.hovered ? [l.target] : l.target === this.hovered ? [l.source] : [])])
    const lit = n => near ? near.has(n) : !marks || marks.has(n.path)
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0)
    ctx.clearRect(0, 0, w, h)
    if (this.onSelect) this.drawGrid(w, h, colors)
    this.drawLand(at, colors)

    for (const l of this.links) {
      const on = near ? l.source === this.hovered || l.target === this.hovered : lit(l.source) && lit(l.target)
      const main = near || [l.source, l.target].some(n => marks?.get(n.path)?.color === 'focus')
      ctx.globalAlpha = !on ? .06 : main ? .85 : marks ? .3 : .32
      ctx.strokeStyle = on && !near && marks ? colors[marks.get(l.source.path).color] : colors.road
      ctx.lineWidth = on && main ? 2 : 1.2
      ctx.setLineDash(l.confirmed ? [] : [4, 4])
      ctx.beginPath(); 
      const [x, y] = at(l.source), [x2, y2] = at(l.target) // roads bend a little, always to the same side
      ctx.moveTo(x, y); ctx.quadraticCurveTo((x + x2) / 2 + (y2 - y) * .1, (y + y2) / 2 - (x2 - x) * .1, x2, y2); ctx.stroke()
    }
    ctx.setLineDash([])
    const size = n => Math.max(n.radius * Math.min(view.scale, 1.4), 2.5)
    for (const n of this.nodes.toSorted((a, b) => lit(a) - lit(b))) { // faded dots first, so they never cover the rest
      const mark = marks?.get(n.path)
      ctx.globalAlpha = lit(n) || mark ? 1 : .3
      ctx.beginPath(); ctx.arc(...at(n), size(n), 0, 7)
      ctx.fillStyle = colors.town; ctx.fill() // so that roads do not show through pale dots
      if (mark) { ctx.globalAlpha *= mark.strength; ctx.fillStyle = colors[mark.color]; ctx.fill(); ctx.globalAlpha = 1 }
      ctx.lineWidth = this.onSelect ? 2 : 1.2
      ctx.strokeStyle = colors.outline; ctx.stroke()
    }
    if (!this.onSelect) return ctx.globalAlpha = 1

    // Labels: most important first, skipping any that would cover another.
    ctx.font = '600 13px "Mona Sans", system-ui, sans-serif'
    ctx.textAlign = 'center'
    const rank = n => (n === this.hovered ? 1e6 : 0) + (near?.has(n) ? 1e5 : 0) + (marks?.has(n.path) ? 1e4 * marks.get(n.path).strength : 0) + n.radius
    const placed = []
    for (const n of this.nodes.toSorted((a, b) => rank(b) - rank(a))) {
      if (!lit(n) || placed.length > 45) continue
      const [x, y] = at(n), text = n === this.hovered ? n.path : n.label
      const half = ctx.measureText(text).width / 2 + 3, box = [x - half, y + size(n) + 2, x + half, y + size(n) + 18]
      if (placed.some(p => box[0] < p[2] && box[2] > p[0] && box[1] < p[3] && box[3] > p[1])) continue
      placed.push(box)
      ctx.globalAlpha = 1
      ctx.lineWidth = 3; ctx.strokeStyle = this.landColor(n.country, colors); ctx.lineJoin = 'round'
      ctx.strokeText(text, x, box[1] + 12)
      ctx.fillStyle = colors.ink; ctx.fillText(text, x, box[1] + 12)
    }
    ctx.globalAlpha = 1
  }

  nodeAt(e) {
    const { view } = this
    let best = null, distance = 14
    for (const n of this.nodes) {
      const d = Math.hypot(n.x * view.scale + view.x - e.offsetX, n.y * view.scale + view.y - e.offsetY) - n.radius * view.scale
      if (d < distance) [best, distance] = [n, d]
    }
    return best
  }

  listen() {
    const { canvas } = this
    let last = null, moved = 0
    canvas.addEventListener('pointerdown', e => {
      canvas.setPointerCapture(e.pointerId)
      last = e; moved = 0
      this.dragged = this.nodeAt(e)
    })
    canvas.addEventListener('pointermove', e => {
      if (!last) {
        const over = this.nodeAt(e)
        if (over !== this.hovered) { this.hovered = over; canvas.style.cursor = over ? 'pointer' : 'grab'; this.draw() }
        return
      }
      const dx = e.clientX - last.clientX, dy = e.clientY - last.clientY
      moved += Math.abs(dx) + Math.abs(dy)
      last = e
      if (moved < 5) return
      this.userMoved = true
      if (this.dragged) { this.dragged.x += dx / this.view.scale; this.dragged.y += dy / this.view.scale }
      else { this.view.x += dx; this.view.y += dy }
      if (this.dragged) this.buildBridges()
      this.draw()
    })
    const release = () => {
      if (last && moved < 5) this.onSelect(this.dragged?.path ?? null)
      last = this.dragged = null
    }
    canvas.addEventListener('pointerup', release)
    canvas.addEventListener('pointercancel', () => { last = this.dragged = null })
    canvas.addEventListener('pointerleave', () => { this.hovered = null; this.draw() })
    canvas.addEventListener('wheel', e => {
      e.preventDefault()
      const { view } = this, scale = Math.min(Math.max(view.scale * Math.exp(-e.deltaY * .0015), .1), 6), by = scale / view.scale
      this.view = { scale, x: e.offsetX - (e.offsetX - view.x) * by, y: e.offsetY - (e.offsetY - view.y) * by }
      this.userMoved = true
      this.draw()
    }, { passive: false })
  }
}

// Returns a function that gives the country of a path: its folder, cut at the depth that makes a readable map.
function countries(files) {
  const folders = files.map(f => f.path.split('/').slice(0, -1)), deepest = Math.max(0, ...folders.map(f => f.length))
  let depth = 1
  while (depth < deepest && new Set(folders.map(f => f.slice(0, depth + 1).join('/'))).size <= COUNTRIES) depth++
  return path => path.split('/').slice(0, -1).slice(0, depth).join('/')
}
