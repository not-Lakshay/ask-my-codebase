// The dependency map: a force-directed drawing on a canvas. Files push each other apart, dependencies
// pull like springs, and files in the same folder drift together.

const MAX_FILES = 600 // every file pushes every other one, so the work grows with the square of this
const STILL = matchMedia('(prefers-reduced-motion: reduce)').matches

class DependencyMap {
  constructor(canvas, onSelect) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.onSelect = onSelect
    this.nodes = []
    this.links = []
    this.view = { x: 0, y: 0, scale: 1 }
    this.marks = null // Map of path -> { color, strength }; everything else fades
    this.energy = 0
    this.userMoved = false
    new ResizeObserver(() => this.resize()).observe(canvas)
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.draw())
    this.listen()
  }

  setData(files, links) {
    const used = new Map(files.map(f => [f.id, 0])), degree = new Map(used)
    links = links.filter(l => used.has(l.source) && used.has(l.target))
    for (const l of links) {
      used.set(l.target, used.get(l.target) + 1)
      for (const end of [l.source, l.target]) degree.set(end, degree.get(end) + 1)
    }
    files = files.toSorted((a, b) => degree.get(b.id) - degree.get(a.id)).slice(0, MAX_FILES)
    const old = new Map(this.nodes.map(n => [n.path, n])), folders = [...new Set(files.map(f => folderOf(f.path)))]
    const sameName = Object.groupBy(files, f => f.path.split('/').pop())
    this.nodes = files.map((f, i) => {
      const angle = folders.indexOf(folderOf(f.path)) / folders.length * 2 * Math.PI, before = old.get(f.path)
      return {
        ...f, folder: folderOf(f.path), degree: degree.get(f.id),
        label: f.path.split('/').slice(sameName[f.path.split('/').pop()].length > 1 ? -2 : -1).join('/'),
        radius: 4 + Math.sqrt(used.get(f.id)) * 2, vx: 0, vy: 0,
        x: before?.x ?? Math.cos(angle) * 220 + Math.cos(i * 2.4) * 40,
        y: before?.y ?? Math.sin(angle) * 220 + Math.sin(i * 2.4) * 40,
      }
    })
    const byId = new Map(this.nodes.map(n => [n.id, n]))
    this.links = links.map(l => ({ ...l, source: byId.get(l.source), target: byId.get(l.target) })).filter(l => l.source && l.target)
    this.userMoved = false
    this.energy = 1
    if (STILL) while (this.energy > 0) this.step()
    this.fit()
    this.run()
  }

  step() {
    const { nodes, links, energy } = this, folders = {}
    for (const n of nodes) {
      const f = folders[n.folder] ??= { x: 0, y: 0, count: 0 }
      f.x += n.x; f.y += n.y; f.count++
    }
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i], f = folders[a.folder]
      a.vx += (f.x / f.count - a.x) * .03 * energy - a.x * .012 * energy
      a.vy += (f.y / f.count - a.y) * .03 * energy - a.y * .012 * energy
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
      if (this.energy > 0) for (let i = 0; i < 2; i++) this.step()
      if (!this.userMoved) this.fit(false)
      this.draw()
      if (this.energy > 0) requestAnimationFrame(frame)
      else this.running = false
    }
    requestAnimationFrame(frame)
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
    const scale = Math.min((w - 140) / (right - left + 1), (h - 150) / (bottom - top + 1), 3.5)
    this.view = { scale, x: w / 2 - (left + right) / 2 * scale, y: h / 2 - (top + bottom) / 2 * scale }
    if (draw) this.draw()
  }

  mark(marks) { this.marks = marks; this.draw() }

  color(name) { // canvas cannot read CSS variables that use light-dark(), so let the browser work them out
    this.canvas.style.color = `var(--${name})`
    return getComputedStyle(this.canvas).color
  }

  draw() {
    const { ctx, view, marks } = this, { clientWidth: w, clientHeight: h } = this.canvas
    const colors = Object.fromEntries(['node', 'link', 'text', 'stage', 'focus', 'heat', 'cycle'].map(n => [n, this.color(n)]))
    const at = n => [n.x * view.scale + view.x, n.y * view.scale + view.y]
    const near = this.hovered && new Set([this.hovered, ...this.links.flatMap(l => l.source === this.hovered ? [l.target] : l.target === this.hovered ? [l.source] : [])])
    const lit = n => near ? near.has(n) : !marks || marks.has(n.path)
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0)
    ctx.clearRect(0, 0, w, h)

    for (const l of this.links) {
      const on = near ? l.source === this.hovered || l.target === this.hovered : lit(l.source) && lit(l.target)
      const main = near || [l.source, l.target].some(n => marks?.get(n.path)?.color === 'focus')
      ctx.globalAlpha = !on ? .1 : main ? .9 : marks ? .3 : .55
      ctx.strokeStyle = on && !near && marks ? colors[marks.get(l.source.path).color] : colors.link
      ctx.lineWidth = on && main ? 1.6 : 1
      ctx.setLineDash(l.confirmed ? [] : [4, 4])
      ctx.beginPath(); ctx.moveTo(...at(l.source)); ctx.lineTo(...at(l.target)); ctx.stroke()
    }
    ctx.setLineDash([])
    const size = n => Math.max(n.radius * Math.min(view.scale, 1.4), 2.5)
    for (const n of this.nodes.toSorted((a, b) => lit(a) - lit(b))) { // faded dots first, so they never cover the rest
      const mark = marks?.get(n.path)
      ctx.globalAlpha = lit(n) || mark ? 1 : .22
      ctx.beginPath(); ctx.arc(...at(n), size(n), 0, 7)
      ctx.fillStyle = colors.stage; ctx.fill() // so that lines do not show through pale dots
      ctx.globalAlpha *= mark?.strength ?? 1
      ctx.fillStyle = colors[mark?.color ?? 'node']; ctx.fill()
    }

    // Labels: most important first, skipping any that would cover another.
    ctx.font = '12px "Segoe UI Variable Text", system-ui, sans-serif'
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
      ctx.lineWidth = 3; ctx.strokeStyle = colors.stage; ctx.lineJoin = 'round'
      ctx.strokeText(text, x, box[1] + 12)
      ctx.fillStyle = colors.text; ctx.fillText(text, x, box[1] + 12)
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

function folderOf(path) { return path.split('/').slice(0, -1).join('/') }
