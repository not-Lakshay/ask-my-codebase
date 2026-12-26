const $ = id => document.getElementById(id)
const SUMMARY = [0, 1] // the steps of the guided path that every project opens with
const GUIDED = { 2: 'How does it work, step by step?', 3: 'Which files matter most, and why?', 4: 'How is it designed?' }
const LEVELS = ['beginner', 'learner', 'developer']
let level = LEVELS.includes(localStorage.level) ? localStorage.level : 'beginner'
const TESTS = /(^|\/)(tests?|__tests__|examples?|benchmarks?|docs)\/|(^|\/)test_|[._](test|spec)\./
const FLAT_LEGEND = 'Each dot is a file, bigger when more files need it. Each colored area is a folder. Lines join files that work together, dashed when it is a guess.'
const WORLD_LEGEND = 'Each building is a file, taller when more files need it. Each island is a folder. Lines join files that work together. Drag to turn, click a building to learn about it.'
const STILL_MODE = matchMedia('(prefers-reduced-motion: reduce)')

let repos = [], repo = null, graph = null, rules
window.sources = []
const pick = path => path ? showImpact({ path }) : clearMarks()
const flat = new DependencyMap($('flat'), pick)
let map = flat, world = null, drawn = null // drawn: what the map shows, so that the other one can take over

// The 3D world loads after the page, so the page never waits for it. Without WebGL the flat map stays.
const worldReady = import('./world.js').then(module => {
  world = new module.World($('map'), pick)
  $('shape').hidden = false
  useMap(localStorage.flatMap ? flat : world)
}).catch(error => { console.warn('No 3D map:', error.message); useMap(flat) })

function useMap(next) {
  map = next
  $('map').hidden = next !== world
  if (world) world.labels.hidden = next !== world
  $('flat').hidden = next !== flat
  $('shape').textContent = next === flat ? '3D map' : 'Flat map'
  makeRoom()
  if (drawn) drawMap(...drawn)
}

function drawMap(files, links, tint) {
  drawn = [files, links, tint]
  map.tint = tint
  map.setData(files, links)
}

function el(tag, text = '', props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), { textContent: text }, props)
  node.append(...children)
  return node
}

function say(id, text, bad = false) { $(id).textContent = text; $(id).classList.toggle('bad', bad) }

async function api(path, body) {
  if (window.DEMO) return demoApi(path, body)
  await awake
  const r = await fetch(path, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (r.ok) return r
  const { detail } = await r.json().catch(() => ({}))
  throw new Error(typeof detail === 'string' ? detail : 'That request was not valid.')
}
const getJson = async path => (await api(path)).json()

// The server may be asleep: its free plan stops it when nobody visits, and starting takes about a minute.
// Every request waits for this. Until it is awake, the page offers something to do.
const awake = window.DEMO ? Promise.resolve() : (async () => {
  const slow = setTimeout(startWaiting, 1500)
  const giveUp = Date.now() + 5 * 60_000
  while (true) {
    try {
      const r = await fetch('/api/upload-rules', { signal: AbortSignal.timeout(30_000) })
      if (r.ok && r.headers.get('content-type')?.includes('json')) { rules = await r.json(); break }
    } catch {} // still asleep
    if (Date.now() > giveUp) { clearTimeout(slow); stopWaiting(); throw new Error('The server does not answer. Reload the page in a few minutes.') }
    await new Promise(done => setTimeout(done, 2000))
  }
  clearTimeout(slow)
  stopWaiting()
})()
awake.catch(() => {}) // shown by whoever waits for it

const nameOf = r => r.url.replace(/^https:\/\/github\.com\/|^upload:/, ''), uploaded = r => r.url.startsWith('upload:')
const busy = r => ['queued', 'running'].includes(r.status)
const codeLink = (text, path, start, end = start) => el('button', text, { type: 'button', className: 'link path', title: `Open ${path}`, onclick: () => openCode(path, start, end) })

// ---- Start page ----

const cards = new Map() // repo id -> its card, kept so that polling does not redraw every map
let poll

async function loadRepos() {
  clearTimeout(poll)
  repos = await getJson('/api/repos')
  localStorage.projects = repos.length
  document.body.classList.toggle('has-projects', repos.length > 0)
  $('projects').hidden = !repos.length
  $('how').hidden = repos.length > 0 && !window.DEMO
  showSamples()
  $('cards').replaceChildren(...repos.toReversed().map(r => {
    const card = cards.get(r.id) ?? makeCard(r)
    cards.set(r.id, card)
    updateCard(card, r)
    return card.item
  }))
  if (repo) { // the open project may have been updated meanwhile
    const now = repos.find(r => r.id === repo.id)
    if (now && now.commit !== repo.commit) await openRepo(now)
  }
  followNew()
  if (repos.some(busy)) poll = setTimeout(() => loadRepos().catch(e => say('repo-status', e.message, true)), 1000)
}

function makeCard(r) {
  const card = { picture: el('canvas', '', { ariaHidden: 'true' }), about: el('p', '', { className: 'dim' }), bar: el('progress', '', { ariaLabel: 'Progress' }) }
  card.open = el('button', nameOf(r), { className: 'open', onclick: () => { location.hash = r.id } })
  card.update = el('button', 'Update', { className: 'link', ariaLabel: `Update ${nameOf(r)}`, onclick: () => add(r.url) })
  card.remove = el('button', 'Remove', { className: 'link', ariaLabel: `Remove ${nameOf(r)}`, onclick: () => remove(r) })
  card.item = el('li', '', {}, card.picture, el('div', '', { className: 'about' }, card.open, card.about, card.bar, el('div', '', { className: 'row' }, card.update, card.remove)))
  card.map = new DependencyMap(card.picture)
  card.map.tint = r.id
  return card
}

function updateCard(card, r) {
  const [, n, total] = r.progress.match(/file (\d+) of (\d+)/) ?? []
  card.open.disabled = !r.commit
  card.remove.hidden = !!window.DEMO || busy(r)
  card.update.hidden = card.remove.hidden || uploaded(r) && r.status !== 'failed'
  card.update.textContent = r.status === 'failed' ? 'Try again' : 'Update'
  card.about.textContent = busy(r) ? r.progress || 'Waiting to be read' : r.status === 'failed' ? /repository .*not found|could not read username/is.test(r.progress) ? 'GitHub has no public project at this address.' : r.progress : `${r.files} files${uploaded(r) ? ', uploaded' : ''}`
  card.about.classList.toggle('bad', r.status === 'failed')
  card.bar.hidden = !busy(r)
  if (n) { card.bar.max = total; card.bar.value = n } else card.bar.removeAttribute('value')
  if (!r.commit || card.commit === r.commit) return
  card.commit = r.commit
  getJson(`/api/repos/${r.id}/graph`).then(g => {
    const files = withoutTests(g.files)
    card.map.setData(files.length ? files : g.files, g.links)
  }).catch(() => { card.commit = null }) // try again next time
}

async function adding(work) {
  try { await work(); await loadRepos() }
  catch (e) { say('repo-status', e.message, true) }
}
let opening = null // the project that was just added: it opens by itself when it has been read
const add = url => adding(async () => {
  if (waiting) say('repo-status', 'Got it. It will be added as soon as the server is awake.')
  const { id } = await (await api('/api/repos', { url })).json()
  if (!repos.some(r => r.id === id && r.commit)) opening = id
  $('url').value = ''; say('repo-status', '')
})

function followNew() {
  const mine = repos.find(r => r.id === opening)
  if (!mine) return
  if (busy(mine)) {
    const [, n, total] = mine.progress.match(/file (\d+) of (\d+)/) ?? []
    return showWaiting(`Reading ${nameOf(mine)}${n ? `, file ${n} of ${total}` : ''}. It opens by itself when it is done.`, n ? n / total : null)
  }
  opening = null
  stopWaiting()
  if (mine.commit && document.body.dataset.view === 'home') location.hash = mine.id
}

const remove = r => confirm(`Remove ${nameOf(r)}? Its map and answers are deleted from this app. The original is not touched.`) && adding(async () => {
  const response = await fetch(`/api/repos/${r.id}`, { method: 'DELETE' })
  if (!response.ok) throw new Error((await response.json()).detail)
  cards.delete(r.id)
  say('repo-status', '')
})

// Sends a zip as it is, or the text files of a folder. files: [{ path, file }]
const upload = (name, files) => adding(async () => {
  say('repo-status', `Reading ${name}…`)
  await awake
  const skip = new RegExp(rules.skip), zip = files.length === 1 && /\.zip$/i.test(files[0].path)
  if (!zip) files = files.filter(f => rules.endings.some(e => f.path.endsWith(e)) && !skip.test(f.path) && f.file.size <= rules.max_file_bytes)
  if (!files.length) throw new Error(`No code or text files were found in ${name}.`)
  if (files.reduce((sum, f) => sum + f.file.size, 0) > rules.max_bytes) throw new Error(`${name} is over the limit of ${rules.max_bytes / 1e6} MB.`)
  const body = zip ? files[0].file : JSON.stringify(Object.fromEntries(await Promise.all(files.map(async f => [f.path, await f.file.text()]))))
  const r = await fetch('/api/uploads?' + new URLSearchParams({ name: name.replace(/\.zip$/i, '') }), { method: 'PUT', headers: { 'Content-Type': zip ? 'application/zip' : 'application/json' }, body })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? 'The upload failed.')
  opening = (await r.json()).id
  say('repo-status', '')
})

$('add').onsubmit = event => { event.preventDefault(); add($('url').value) }
$('pick-folder').onclick = () => $('folder').click()
$('pick-zip').onclick = () => $('zip').click()
$('folder').onchange = $('zip').onchange = event => {
  const files = [...event.target.files].map(file => ({ path: file.webkitRelativePath || file.name, file }))
  event.target.value = '' // so that choosing the same one again counts as a change
  if (files.length) upload(files[0].path.split('/')[0], files)
}
for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) addEventListener(type, event => {
  event.preventDefault() // also stops the browser from opening a file dropped beside the box
  document.body.classList.toggle('dropping', (type === 'dragenter' || type === 'dragover') && !window.DEMO && document.body.dataset.view === 'home')
})
addEventListener('drop', async event => {
  document.body.classList.remove('dropping')
  const entries = [...event.dataTransfer.items].map(i => i.webkitGetAsEntry()).filter(Boolean) // must be read before any await
  if (!entries.length || window.DEMO || document.body.dataset.view !== 'home') return
  say('repo-status', `Reading ${entries[0].name}…`)
  try { upload(entries[0].name, (await Promise.all(entries.map(filesIn))).flat()) }
  catch { say('repo-status', 'That could not be read. Try the button instead.', true) }
})

async function filesIn(entry) {
  const path = entry.fullPath.slice(1)
  if (entry.isFile) return [{ path, file: await new Promise((yes, no) => entry.file(yes, no)) }]
  if (/^(node_modules|\.git|\.?venv|site-packages)$/.test(entry.name)) return []
  const reader = entry.createReader(), found = []
  for (let some; (some = await new Promise((yes, no) => reader.readEntries(yes, no))).length;) found.push(...some) // it hands out 100 at a time
  return (await Promise.all(found.map(filesIn))).flat()
}

// ---- One project ----

async function show() {
  const id = +location.hash.slice(1), next = repos.find(r => r.id === id && r.commit)
  document.body.dataset.view = next ? 'work' : 'home'
  document.title = next ? `${nameOf(next)} · Codebase Intelligence` : 'Codebase Intelligence'
  scrollTo(0, 0)
  makeRoom()
  if (!next) { repo = null; return story || startStory() }
  stopStory()
  if (next.id !== repo?.id) await openRepo(next)
}

async function openRepo(next) {
  repo = next
  resetAnswer(); $('code').hidden = true; $('question').value = ''; $('find').value = ''; $('matches').replaceChildren()
  $('name').textContent = nameOf(repo)
  $('size').textContent = ''
  if (window.DEMO) await openDemo(repo.id)
  const loaded = await getJson(`/api/repos/${next.id}/graph`)
  if (repo !== next) return // left again while it was loading
  graph = loaded
  $('size').textContent = `${repo.files} files`
  $('show-tests').checked = graph.files.every(f => TESTS.test(f.path))
  openTab('summary')
  drawGraph()
  showSummary()
}

const withoutTests = files => files.filter(f => !TESTS.test(f.path))

function showMostUsed() {
  const top = map.nodes.toSorted((a, b) => b.users - a.users).slice(0, 8).filter(n => n.users)
  $('impact').replaceChildren(el('p', 'Click a building to learn what that file does and which others need it.'))
  if (!top.length) return
  $('impact').append(el('h2', 'The most important files'), el('p', 'Many other files need these to work.', { className: 'dim' }), ...top.map(n => {
    const bar = el('i')
    bar.style.setProperty('--land', `var(--${map.landOf(n.country)})`)
    bar.style.setProperty('--share', n.users / top[0].users * 100 + '%')
    return el('button', '', { className: 'most', onclick: () => showImpact({ path: n.path }) }, el('span', n.label, { className: 'path' }), el('span', `needed by ${n.users}`), bar)
  }))
}

function drawGraph() {
  const files = $('show-tests').checked ? graph.files : withoutTests(graph.files), shown = new Set(files.map(f => f.id))
  graph.shownCycles = graph.cycles.filter(c => c.every(id => shown.has(id)))
  $('cycles').hidden = !graph.shownCycles.length
  $('cycles').textContent = `Circular imports: ${graph.shownCycles.length}`
  $('empty').hidden = files.length > 0
  $('empty').textContent = 'No dependencies found. The map covers Python and JavaScript files.'
  drawMap(files, graph.links, repo.id)
  clearMarks()
  showMostUsed()
}

// ---- Code viewer ----

let latestCode = 0
async function openCode(path, start = 1, end = start) {
  const mine = ++latestCode
  let text, failed
  try { text = (await getJson(`/api/repos/${repo.id}/file?` + new URLSearchParams({ path }))).text } catch (e) { failed = e.message }
  if (mine !== latestCode) return
  const lines = failed ? 0 : text.split('\n').length
  $('code').hidden = false
  $('code-title').textContent = path
  $('code-link').hidden = uploaded(repo)
  $('code-explain').hidden = !!failed || !!window.DEMO
  $('code-explain').onclick = () => explainFile(path)
  $('code-link').href = `${repo.url}/blob/${repo.commit}/${path.split('/').map(encodeURIComponent).join('/')}#L${start}-L${end}`
  $('code-text').textContent = failed ?? text
  $('code-numbers').textContent = Array.from({ length: lines }, (_, i) => i + 1).join('\n')
  $('code-mark').style.top = 12 + (start - 1) * 20 + 'px' // 12 and 20 match the padding and line height in style.css
  $('code-mark').style.height = failed ? 0 : (end - start + 1) * 20 + 'px'
  $('code-body').scrollTo(0, Math.max(0, (start - 5) * 20))
  $('code-body').focus({ preventScroll: true })
}
$('code-close').onclick = () => { $('code').hidden = true }
addEventListener('keydown', e => { if (e.key === 'Escape') $('code').hidden = true })

// ---- Marks on the map ----

let selected = null // what the impact shown on the map is about
function mark(marks, legend) { selected = null; $('cycles').setAttribute('aria-pressed', 'false'); $('legend').textContent = legend; map.mark(marks) }
function clearMarks() { mark(null, graph?.files.length ? map === flat ? FLAT_LEGEND : WORLD_LEGEND : '') }

$('cycles').onclick = () => {
  if ($('cycles').getAttribute('aria-pressed') === 'true') return clearMarks()
  const path = new Map(graph.files.map(f => [f.id, f.path]))
  mark(new Map(graph.shownCycles.flat().map(id => [path.get(id), { color: 'cycle', strength: 1 }])), 'These files import each other in a circle while loading, so the order they load in matters.')
  $('cycles').setAttribute('aria-pressed', 'true')
}

// ---- Impact ----

let latestImpact = 0
async function showImpact({ path, symbol }, show = true) {
  if (show) openTab('impact')
  $('matches').replaceChildren(); $('find').value = ''
  const mine = ++latestImpact, name = path ?? symbol.qualname
  let results
  try { results = await getJson(`/api/repos/${repo.id}/impact?` + new URLSearchParams(path ? { path } : { symbol_id: symbol.id })) }
  catch (e) { return $('impact').replaceChildren(el('p', e.message, { className: 'bad' })) }
  if (mine !== latestImpact) return // a newer click is already loading

  const strength = steps => Math.max(1 - (steps - 1) * .28, .3), marks = new Map()
  for (const r of results.toReversed()) marks.set(r.path, { color: 'heat', strength: strength(r.steps) })
  marks.set(path ?? symbol.path, { color: 'focus', strength: 1 })
  const drawn = new Set(map.nodes.map(n => n.path)), files = new Set(results.map(r => r.path))
  const hidden = [...files].filter(p => !drawn.has(p)).length
  mark(marks, `Blue is ${name.split('/').pop()}. ` + (!files.size ? 'No other file needs it.' : hidden === files.size ? 'The files that need it are hidden.' : 'Red files need it, paler when they need it through others.'))
  selected = { path, symbol }

  const direct = results.filter(r => r.steps === 1).length, all = files.size, simple = level === 'beginner', inferred = results.filter(r => !r.confirmed).length
  const head = [el('h2', name.split('/').pop())]
  if (path && !window.DEMO) head.push(el('button', 'What does this file do?', { className: 'wide', onclick: () => explainFile(path) }))
  if (symbol) head.push(codeLink(`${symbol.path}:${symbol.start_line}`, symbol.path, symbol.start_line, symbol.end_line))
  else head.push(codeLink('Read this file', path))
  if (!results.length) head.push(el('p', simple ? 'No other file seems to need this one, so changing it is fairly safe.' : 'Nothing found that depends on this. Calls made through frameworks or dynamic code cannot be seen.'))
  else head.push(el('p', simple || path ? `If somebody changes it, ${all} other ${all === 1 ? 'file' : 'files'} may need a check: ${direct} ${direct === 1 ? 'uses' : 'use'} it directly${results.length > direct ? `, and ${results.length - direct} need those` : ''}.` : `${direct} direct, ${results.length - direct} further away`))
  if (inferred && !simple) head.push(el('p', `${inferred} inferred: a method with this name is called there, but on a value of unknown type, so it may be a different one.`, { className: 'dim' }))
  if (hidden && !simple) {
    const note = el('p', `${hidden === files.size ? hidden === 1 ? 'The only' : `All ${hidden}` : `${hidden} of the ${files.size}`} ${files.size === 1 ? 'file that depends on this is' : 'files that depend on this are'} missing from the map. `, { className: 'dim' })
    if ($('show-tests').checked) note.append(`It draws only the ${MAX_FILES} most connected files.`)
    else note.append(el('button', 'Show tests and examples', { className: 'link', onclick: () => $('show-tests').click() }))
    head.push(note)
  }
  $('impact').replaceChildren(...head, ...Object.entries(Object.groupBy(results, r => r.steps)).flatMap(([steps, group]) => impactGroup(+steps, group, strength(+steps), !!path)))
}

function impactGroup(steps, group, strength, wholeFiles) {
  const title = el('h3', steps === 1 ? level === 'beginner' ? `Need it directly (${group.length})` : `Uses it directly (${group.length})` : level === 'beginner' ? `Need it through ${steps - 1} other${steps > 2 ? 's' : ''} (${group.length})` : `${steps} steps away (${group.length})`)
  title.style.setProperty('--strength', strength)
  const how = r => wholeFiles ? (steps > 1 ? `uses ${r.uses}` : '') : `${r.symbol ?? 'File-level code'} uses ${r.uses}`
  if (level === 'beginner') { // names are enough: each file once, without code
    const names = [...new Set(group.map(r => r.path))]
    return [title, el('p', '', { className: 'names' }, ...names.slice(0, 24).map(p => el('button', p.split('/').pop(), { className: 'plain', title: p, onclick: () => showImpact({ path: p }) })), names.length > 24 ? ` and ${names.length - 24} more` : '')]
  }
  const list = el('ul'), row = r => el('li', '', {},
    codeLink(`${r.path}:${r.line}`, r.path, r.line),
    ...r.confirmed ? [] : [el('span', 'Inferred', { className: 'tag' })],
    el('div', how(r), { className: 'dim' }),
    el('code', r.code))
  list.append(...group.slice(0, 15).map(row))
  if (group.length <= 15) return [title, list]
  const more = el('button', `Show ${group.length - 15} more`, { className: 'link', onclick: () => { list.append(...group.slice(15).map(row)); more.remove() } })
  return [title, list, more]
}

let latestFind = 0
$('find').oninput = async () => {
  const text = $('find').value.trim(), mine = ++latestFind
  if (text.length < 2 || !repo) return $('matches').replaceChildren()
  const symbols = await getJson(`/api/repos/${repo.id}/symbols?` + new URLSearchParams({ q: text })).catch(() => [])
  if (mine !== latestFind) return
  const files = graph.files.filter(f => f.path.toLowerCase().includes(text.toLowerCase())).slice(0, 6)
  const item = (label, note, target) => el('li', '', {}, el('button', '', { onclick: () => showImpact(target) }, el('span', label, { className: 'path' }), el('div', note, { className: 'dim' })))
  $('matches').replaceChildren(
    ...symbols.slice(0, 10).map(s => item(s.qualname, `${s.kind} in ${s.path}`, { symbol: s })),
    ...files.map(f => item(f.path, 'file', { path: f.path })))
  if (!$('matches').children.length) $('matches').append(el('li', 'No match', { className: 'dim' }))
}

// ---- Ask ----

function resetAnswer() {
  window.sources = []
  say('status', '')
  $('asked').hidden = $('deeper').hidden = true
  for (const id of ['steps', 'answer', 'sources']) $(id).replaceChildren()
}

// Builds DOM nodes, never HTML strings: model output and repo code are untrusted.
function renderAnswer(text, target = $('answer'), sources = window.sources) {
  text = text.replace(/^[ \t]*[*-][ \t]+/gm, '• ')
  target.replaceChildren(...text.split(/(```[\s\S]*?(?:```|$(?![\s\S]))|`[^`\n]+`|\*\*[^*\n]+\*\*|\[\d+(?:, ?\d+)*\]|^#+ .*$)/m).flatMap(part => {
    if (part.startsWith('```')) return el('pre', part.replace(/^```\w*\n?|\n?```$/g, ''))
    if (/^`.+`$/.test(part)) return el('code', part.slice(1, -1))
    if (/^\*\*.+\*\*$/.test(part)) return el('strong', part.slice(2, -2).replaceAll('`', ''))
    if (/^#+ /.test(part)) return el('strong', part.replace(/^#+ /, ''))
    if (/^\[\d/.test(part)) return part.match(/\d+/g).map(n => {
      const s = sources[n - 1]
      return s ? codeLink(`[${n}]`, s.path, s.start_line, s.end_line) : `[${n}]`
    })
    return part
  }))
}

function renderSources() {
  $('sources').replaceChildren(...sources.map((s, i) => el('details', '', {},
    el('summary', `[${i + 1}] ${s.path}:${s.start_line}-${s.end_line} `, { className: 'path' }, codeLink('Open', s.path, s.start_line, s.end_line)),
    el('pre', s.content))))
}

function markCited(text, { path, step }) {
  const cited = [...text.matchAll(/\[(\d+(?:, ?\d+)*)\]/g)].flatMap(m => m[1].split(',')).map(n => sources[n - 1]?.path).filter(Boolean)
  if (path && !cited.includes(path)) cited.push(path)
  if (!cited.length) return step == null && say('status', level === 'beginner' ? 'The AI did not say where in the code this comes from, so it may be wrong.' : 'This answer cites no code, so treat it as a guess.', true)
  if (!cited.some(p => map.nodes.some(n => n.path === p))) return $('legend').textContent = 'The files cited in the answer are not on the map.'
  mark(new Map(cited.map(p => [p, { color: 'focus', strength: 1 }])), level === 'beginner' ? 'The answer comes from the blue files.' : 'Blue files are cited in the answer.')
}

const STEPS = {
  search_code: a => `Searched for "${a.query}"`, read_file: a => `Read ${a.path} from line ${a.start_line ?? 1}`,
  find_usages: a => `Looked up what uses ${a.name}`, list_files: a => `Listed files matching "${a.text ?? ''}"`,
}

// Sends one question and hands over each event as it arrives. Stops when another project is opened.
async function stream(body, on) {
  const asked = repo
  const response = await api('/api/ask', { repo_id: repo.id, level, ...body })
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = '', finished = false
  for (let r; !(r = await reader.read()).done;) {
    if (repo !== asked) { reader.cancel(); return false }
    const lines = (buffer + r.value).split('\n')
    buffer = lines.pop()
    for (const e of lines.map(line => JSON.parse(line))) {
      if (e.type === 'error') throw new Error(e.message)
      if (e.type === 'done') finished = true
      on(e)
    }
  }
  if (!finished) throw new Error('The connection dropped before the answer finished.')
  return true
}

let asking = 0, lastRun = null
async function run(body, title, show = true) {
  lastRun = [body, title, false]
  const mine = ++asking, button = $('ask').querySelector('.row > button')
  let text = ''
  if (show) openTab('ask')
  resetAnswer(); if (show) clearMarks()
  $('asked').hidden = false; $('asked').textContent = title
  $('panel').scrollTo({ top: 0 })
  button.disabled = true; say('status', body.path ? 'Reading the file…' : 'Reading the code…')
  try {
    const complete = await stream(body, e => {
      if (mine !== asking) return
      if (e.type === 'token') { text += e.text; renderAnswer(text); say('status', 'Answering…') }
      if (e.type === 'step') { text = ''; renderAnswer(''); $('steps').append(el('li', STEPS[e.tool]?.(e.args) ?? e.tool)); say('status', 'Exploring…') }
      if (e.type === 'sources') { window.sources = e.sources; renderSources() }
      if (e.type === 'done') say('status', level !== 'developer' ? '' : `${window.DEMO ? 'Recorded answer, originally' : e.cached ? 'From cache' : 'Answered'} in ${(e.total_ms / 1000).toFixed(1)} s`)
    })
    if (!complete || mine !== asking) return
    if (show) markCited(text, body)
    offerDepth(body, title)
  } catch (e) { if (mine === asking) say('status', e.message, true) }
  finally { if (mine === asking) button.disabled = false }
  loadStats()
}

const explainFile = path => { $('code').hidden = true; run({ path }, `What does ${path.split('/').pop()} do?`) }

function offerDepth(body, title) { // the same question, one level simpler or deeper
  const at = LEVELS.indexOf(level), again = to => () => { setLevel(LEVELS[to]); run(body, title) }
  $('deeper').hidden = !!window.DEMO && !body.step
  $('deeper').replaceChildren(
    ...at > 0 ? [el('button', 'Explain it simpler', { className: 'plain', onclick: again(at - 1) })] : [],
    ...at < 2 ? [el('button', 'Go deeper', { className: 'plain', onclick: again(at + 1) })] : [])
}

$('ask').onsubmit = event => {
  event.preventDefault()
  const question = $('question').value
  run({ question, mode: level === 'beginner' ? 'rag' : $('ask').elements.mode.value }, question)
}

// ---- Summary: what every project opens with ----

let latestSummary = 0
async function showSummary() {
  const mine = ++latestSummary
  $('about').replaceChildren(el('p', '', { className: 'waiting' })); $('parts').replaceChildren(el('li', '', { className: 'waiting' }), el('li', '', { className: 'waiting' }))
  say('summary-status', 'Reading the project to explain it…')
  try {
    for (const step of SUMMARY) {
      let text = '', sources = []
      const complete = await stream({ step }, e => {
        if (mine !== latestSummary) return
        if (e.type === 'sources') sources = e.sources
        if (e.type !== 'token') return
        text += e.text
        // Beginners see no source numbers here, since they would only be noise.
        if (step === 0) renderAnswer(level === 'beginner' ? withoutSources(text) : text, $('about'), sources)
        else renderParts(withoutSources(text))
      })
      if (!complete || mine !== latestSummary) return
    }
    say('summary-status', '')
  } catch (e) {
    if (mine !== latestSummary) return
    document.querySelectorAll('#summary-view .waiting').forEach(w => w.remove())
    say('summary-status', `${e.message} You can still explore the map.`, true)
  }
}
const withoutSources = text => text.replace(/\s*\[\d+(?:, ?\d+)*\]/g, '')

// "* `src/app`: what it is for", one line for each part, shown with the color it has on the map.
function renderParts(text) {
  const lines = text.split('\n').map(line => line.match(/^\s*[*•-]\s+\W*([\w./ @-]+?)[`*]*\s*:\s*[`*]*\s*(.+)$/)).filter(Boolean)
  if (!lines.length) return
  $('parts').replaceChildren(...lines.map(([, name, about]) => {
    const land = flatLands().find(l => l.folder === name) ?? flatLands().find(l => l.folder && (l.folder.startsWith(name + '/') || name.startsWith(l.folder + '/')))
    const item = el('li', '', {}, el('h3', name === 'top level' ? 'Main folder' : name.split('/').pop(), { title: name }), el('p', about.replace(/[`*]/g, '').replace(/^./, c => c.toUpperCase())))
    item.style.setProperty('--land', land ? `var(--${map.landOf(land.country)})` : 'var(--line)')
    return item
  }))
}
const flatLands = () => [...new Map(map.nodes.map(n => [n.country, n])).values()]

$('to-map').onclick = () => openTab('impact')
$('to-ask').onclick = () => { openTab('ask'); $('question').focus() }

function setLevel(next) {
  level = localStorage.level = next
  document.body.dataset.level = next
  document.querySelector(`#levels [value=${next}]`).checked = true
}
$('levels').onchange = event => {
  setLevel(event.target.value)
  if (!repo) return
  showSummary()
  if (selected) showImpact(selected, false)
  if (!$('asked').hidden && lastRun) run(...lastRun)
}
setLevel(level)

$('ask').onchange = () => $('mode-help').textContent = $('ask').elements.mode.value !== 'agent' ? 'One search, then an answer' : rules?.public ? 'Step by step, counts as 3' : 'Explores step by step'

async function loadStats() {
  const s = await getJson('/api/stats'), sec = ms => ms == null ? '–' : (ms / 1000).toFixed(1) + ' s'
  $('stats').textContent = s.requests ? `${s.requests} questions so far, ${s.cache_hit_percent}% from cache. First word after ${sec(s.first_token_p50_ms)} typically, ${sec(s.first_token_p95_ms)} for the slowest 5%.` : ''
}

// ---- While something takes long: progress, empty cards, and a game that teaches how to read the map ----

let waiting = null, playing = false

function startWaiting() { // for the server. How long it takes is a guess, so the bar slows down but never stops.
  const begun = Date.now(), tick = () => {
    const s = (Date.now() - begun) / 1000
    showWaiting(s < 75 ? 'Waking up the server. This takes about a minute, and the page continues by itself.' : 'Nearly there. The server is a bit slow today.', 1 - Math.exp(-s / 30))
  }
  tick()
  waiting = setInterval(tick, 500)
  const count = Math.min(localStorage.projects ?? 0, 4)
  if (count > 0 && !repos.length) {
    document.body.classList.add('has-projects')
    $('projects').hidden = false
    $('how').hidden = true
    $('cards').replaceChildren(...Array.from({ length: count }, () => el('li', '', { className: 'empty', ariaHidden: 'true' }, el('div'), el('p'), el('p'))))
  }
}

function showWaiting(text, share) {
  if ($('wait-text').textContent !== text) $('wait-text').textContent = text
  if (share == null) $('wait-bar').removeAttribute('value'); else $('wait-bar').value = share
  if (!$('wait').hidden) return
  $('wait').hidden = false
  $('story').hidden = true
  play()
}

function stopWaiting() {
  clearInterval(waiting)
  waiting = null
  if ($('wait').hidden) return
  $('wait').hidden = $('game').hidden = true
  $('story').hidden = playing = false
  if (story) map.mark(null)
}

// "Which of these two do more files need?" The taller building is the answer.
async function play() {
  await Promise.all([samplesReady, worldReady])
  if ($('wait').hidden || !story || !samples.length) return
  playing = true
  let round = 0, right = 0
  const users = Map.groupBy(drawn[1], l => l.target), files = drawn[0].map(f => ({ ...f, users: users.get(f.id)?.map(l => l.source) ?? [] }))
  const byId = new Map(files.map(f => [f.id, f.path])), short = f => f.path.split('/').slice(-2).join('/')
  const ask = () => {
    const pick = () => files[Math.floor(Math.random() * files.length)]
    let a, b
    do { a = pick(); b = pick() } while (Math.abs(a.users.length - b.users.length) < 3)
    map.mark(new Map([a, b].map(f => [f.path, { color: 'focus', strength: 1 }])))
    $('game-text').replaceChildren(el('strong', round ? 'Next one: ' : 'A quick game: '), `which of the two blue files do more files need? The map ${narrow.matches ? 'below ' : ''}gives it away.`)
    $('choices').replaceChildren(...[a, b].map(f => el('button', short(f), { type: 'button', className: 'plain', onclick: () => answer(f, a, b) })))
  }
  const answer = (chosen, a, b) => {
    const [best, other] = a.users.length > b.users.length ? [a, b] : [b, a]
    round++
    if (chosen === best) right++
    map.mark(new Map([[best.path, { color: 'focus', strength: 1 }], ...best.users.filter(id => byId.get(id) !== best.path).map(id => [byId.get(id), { color: 'heat', strength: 1 }])]))
    const next = el('button', 'Next one', { type: 'button', onclick: ask })
    $('game-text').replaceChildren(el('strong', chosen === best ? 'Right! ' : 'Not this time. '), `${best.users.length} files need ${short(best)}, now red. ${other.users.length ? `Only ${other.users.length} ${other.users.length === 1 ? 'needs' : 'need'}` : 'None need'} ${short(other)}. Taller buildings are needed by more files.`)
    $('choices').replaceChildren(next, el('span', `${right} of ${round} right`, { className: 'dim' }))
    next.focus({ preventScroll: true })
  }
  $('game').hidden = false
  ask()
}

// ---- Page ----

$('themes').querySelector(`[value=${document.documentElement.dataset.theme}]`).checked = true
$('themes').onchange = event => {
  document.documentElement.dataset.theme = localStorage.theme = event.target.value
  document.dispatchEvent(new Event('themechange'))
}

const TABS = ['summary', 'impact', 'ask']
function openTab(name) {
  const wide = name === 'summary', changed = wide !== document.body.classList.contains('reading')
  document.body.classList.toggle('reading', wide)
  for (const t of TABS) {
    $(`tab-${t}`).setAttribute('aria-selected', t === name)
    $(`tab-${t}`).tabIndex = t === name ? 0 : -1
    $(`${t}-view`).hidden = t !== name
  }
  if (changed) makeRoom(true)
}
for (const [i, name] of TABS.entries()) {
  $(`tab-${name}`).onclick = () => openTab(name)
  $(`tab-${name}`).onkeydown = e => {
    const to = TABS[(i + { ArrowRight: 1, ArrowLeft: 2 }[e.key]) % 3]
    if (to) { openTab(to); $(`tab-${to}`).focus() }
  }
}
$('examples').replaceChildren(el('p', 'Good questions to start with', { className: 'dim' }), ...Object.entries(GUIDED).map(([step, title]) => el('button', title, { onclick: () => run({ step: +step }, title) })))
$('show-tests').onchange = () => {
  const again = selected
  drawGraph()
  if (again) showImpact(again)
}
$('fit').onclick = () => { map.userMoved = false; map.fit() }
$('shape').onclick = () => {
  const again = selected
  if (map === world) localStorage.flatMap = 1; else localStorage.removeItem('flatMap')
  useMap(map === world ? flat : world)
  clearMarks()
  if (again) showImpact(again)
}

// Tells the map which part of it the page covers.
const narrow = matchMedia('(max-width: 860px)')
const panelRoom = () => document.body.classList.contains('reading') ? Math.min(innerWidth * .52, 720) + 16 : 432 // as in style.css
function makeRoom(fly = false) {
  const home = document.body.dataset.view === 'home', { height } = $('hero').getBoundingClientRect()
  if (home) $('world').style.height = height + 'px'; else $('world').style.height = ''
  flat.left = home ? narrow.matches ? 0 : innerWidth * .48 : narrow.matches ? 0 : panelRoom()
  if (world) {
    world.inset = !home ? narrow.matches ? document.body.classList.contains('reading') ? { left: 0, top: 0, bottom: 24 } : { left: 0, top: 50, bottom: 110 } : { left: panelRoom(), top: 30, bottom: 60 } : narrow.matches ? { left: 0, top: ($('wait').hidden ? $('intro') : $('wait')).offsetTop + ($('wait').hidden ? $('intro') : $('wait')).offsetHeight, bottom: 70 } : { left: innerWidth * .46, top: 10, bottom: $('wait').hidden ? 90 : $('wait').offsetHeight + 30 }
    world.quiet = document.body.classList.contains('reading')
    if (world.idle !== home) world.setIdle(home)
  }
  map.userMoved = false
  map.fit(fly === true)
}
const roomWatch = new ResizeObserver(() => makeRoom())
roomWatch.observe($('hero')); roomWatch.observe($('wait'))

// ---- The start page's world: a real project, in which one file after another changes ----

let samples = [], story, storyPaused = STILL_MODE.matches
const samplesReady = fetch('samples.json').then(r => r.json()).then(list => {
  samples = list.map(s => ({
    ...s, files: s.files.map(([path, symbols], id) => ({ id, path, symbols })), links: s.links.map(([source, target, confirmed]) => ({ source, target, confirmed: !!confirmed })),
  }))
  showSamples()
}).catch(() => {}) // only decoration

function showSamples() {
  if ($('samples').hidden = !!window.DEMO || !samples.length) return
  const mine = new Set(repos.map(r => r.url)), left = samples.toReversed().filter(s => !mine.has(s.url))
  $('samples').hidden = !left.length
  if ($('tries').dataset.shown === left.map(s => s.url).join()) return
  $('tries').dataset.shown = left.map(s => s.url).join()
  $('tries').replaceChildren(...left.map((s, i) => {
    const picture = el('canvas', '', { ariaHidden: 'true' }), name = nameOf(s)
    const item = el('li', '', {}, picture, el('div', '', { className: 'about' }, el('button', name, { className: 'open', ariaLabel: `Add ${name}`, onclick: () => { scrollTo({ top: 0, behavior: 'smooth' }); add(s.url) } }), el('p', `${s.count} files. Click to add it.`, { className: 'dim' })))
    const small = new DependencyMap(picture)
    small.tint = i * 3 + 1
    const files = withoutTests(s.files)
    small.setData(files, s.links)
    return item
  }))
}

// Which files a change to one file may reach, step by step, as a set of marks for the map.
function spread(path, files, links) {
  const users = Map.groupBy(links, l => l.target), marks = new Map(), byId = new Map(files.map(f => [f.id, f.path]))
  let front = files.filter(f => f.path === path).map(f => f.id)
  marks.set(path, { color: 'focus', strength: 1 })
  for (let strength = 1; front.length; strength = Math.max(strength - .28, .3)) {
    front = [...new Set(front.flatMap(id => (users.get(id) ?? []).map(l => l.source)))].filter(id => byId.has(id) && !marks.has(byId.get(id)))
    for (const id of front) marks.set(byId.get(id), { color: 'heat', strength })
  }
  return marks
}

async function startStory() {
  stopStory()
  const mine = story = {}
  await Promise.all([samplesReady, worldReady])
  const sample = samples.at(-1)
  if (story !== mine || !sample) return
  const files = withoutTests(sample.files), ids = new Set(files.map(f => f.id)), links = sample.links.filter(l => ids.has(l.source) && ids.has(l.target))
  map.marks = null
  drawMap(files, links, 0)
  $('story-text').textContent = `This is ${nameOf(sample)}. Every building is a file.`
  $('pause').hidden = false
  $('pause').textContent = storyPaused ? 'Play' : 'Pause'
  if (world) world.paused = storyPaused
  const scenes = ['globals.py', 'config.py', 'json/tag.py', 'ctx.py', 'signals.py'].map(end => files.find(f => f.path.endsWith('/' + end))).filter(Boolean)
    .map(f => { const marks = spread(f.path, files, links); return [f.path, marks, [...marks.values()].filter(m => m.color === 'heat' && m.strength === 1).length] })
    .filter(([, marks, direct]) => direct > 1 && marks.size > direct + 2)
  let turn = 0
  const next = () => {
    if (playing || storyPaused || document.hidden || !scenes.length || scrollY > innerHeight * .7) return mine.timer = setTimeout(next, 1000)
    const scene = scenes[Math.floor(turn / 2) % scenes.length], show = turn++ % 2 === 0
    map.mark(show ? scene[1] : null)
    $('story-text').replaceChildren(...show
      ? ['Change ', el('strong', scene[0].split('/').pop()), ' and ', el('strong', `${scene[1].size - 1} other files`), ' may need a check.']
      : [`This is ${nameOf(sample)}. Every building is a file.`])
    mine.timer = setTimeout(next, show ? 7000 : 2600)
  }
  mine.timer = setTimeout(next, 3200)
}
function stopStory() {
  if (!story) return
  clearTimeout(story.timer)
  story = null
  map.mark(null)
}
$('pause').onclick = () => {
  storyPaused = !storyPaused
  $('pause').textContent = storyPaused ? 'Play' : 'Pause'
  if (world) { world.paused = storyPaused; world.wake() }
}
addEventListener('hashchange', () => show().catch(e => say('status', e.message, true)))

// ---- Hosted demo: no server, so it replays what evals/build_demo.py saved ----

async function demoApi(path, body) {
  const load = name => demoApi[name] ??= fetch(`demo/${name}.json`).then(r => r.json())
  const url = new URL(path, location), q = url.searchParams, id = body?.repo_id ?? url.pathname.split('/')[3]
  if (path === '/api/repos') return Response.json(await load('projects'))
  if (path === '/api/stats') return Response.json({ requests: 0 })
  if (url.pathname.endsWith('/graph')) return Response.json(await load(`${id}-graph`))
  if (url.pathname.endsWith('/file')) {
    const text = (await load(`${id}-files`))[q.get('path')]
    if (text == null) throw new Error('This file is not part of the recorded demo.')
    return Response.json({ text })
  }
  if (url.pathname.endsWith('/impact')) return Response.json((await load(`${id}-impact`))[q.get('path') ?? q.get('symbol_id')] ?? [])
  const { symbols, answers } = await load(id)
  if (url.pathname.endsWith('/symbols')) return Response.json(symbols.filter(s => s.qualname.toLowerCase().includes(q.get('q').toLowerCase())).sort((a, b) => a.qualname.length - b.qualname.length).slice(0, 20))
  if (path === '/answers') return Response.json(answers)
  const a = body.step != null ? answers.find(a => a.step === body.step && a.level === level) : answers.find(a => a.question === body.question && a.mode === $('ask').elements.mode.value)
  if (!a) throw new Error('This was not recorded. Use the full app to ask it.')
  const events = [...a.steps, { type: 'sources', sources: a.sources }, { type: 'token', text: a.text }, { type: 'done', total_ms: a.total_ms }]
  return new Response(events.map(e => JSON.stringify(e) + '\n').join(''))
}

async function openDemo(id) {
  const questions = [...new Set((await (await demoApi('/answers', { repo_id: id })).json()).filter(a => a.step == null).map(a => a.question))]
  $('question').replaceChildren(...questions.map(q => el('option', q)))
}

if (window.DEMO) {
  $('question').replaceWith(el('select', '', { id: 'question', ariaLabel: 'Question' }))
  $('adding').hidden = true
  $('note').hidden = false
  $('note').textContent = window.DEMO
  $('note').append(' ', el('a', 'Open the full app', { href: 'https://codebase-intelligence-ch5t.onrender.com' }), ' (it may take a minute to wake up).')
  $('projects-title').textContent = 'Projects to explore'
  document.body.classList.add('demo')
}

async function loadRules() {
  if (window.DEMO) return
  await awake
  explainPrivacy(rules.public, rules.keep_days)
}

function explainPrivacy(online, days) {
  $('privacy').textContent = !online ? 'They stay on the computer this app runs on.' : `The code of projects you add, from GitHub too, is stored in an online database (Neon) and sent to an AI service (Cloudflare) to answer questions. Do not add secret code. Your projects are visible only in this browser and are deleted after ${days} days without a visit.`
}
explainPrivacy(!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname), 7) // a first guess, so that it can be read before the server is awake

if (!location.hash && !window.DEMO) startStory()
loadRules().then(loadRepos).then(show).catch(e => say(window.DEMO ? 'note' : 'repo-status', e.message, true))
loadStats().catch(() => {})
