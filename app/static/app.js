const $ = id => document.getElementById(id)
const EXAMPLES = ['What does this project do?', 'Where does the program start?', 'How are errors handled?']
const TESTS = /(^|\/)(tests?|__tests__|examples?|benchmarks?|docs)\/|(^|\/)test_|[._](test|spec)\./
const FLAT_LEGEND = 'Each town is a file, bigger when more files use it. Each country is a folder. Roads join files that use each other, dashed when inferred.'
const WORLD_LEGEND = 'Each building is a file, taller when more files use it. Each island is a folder. Arcs join files that use each other, dashed when inferred. Drag to turn.'
const STILL_MODE = matchMedia('(prefers-reduced-motion: reduce)')

let repos = [], repo = null, graph = null, sources = [], rules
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
  const r = await fetch(path, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (r.ok) return r
  const { detail } = await r.json().catch(() => ({}))
  throw new Error(typeof detail === 'string' ? detail : 'That request was not valid.')
}
const getJson = async path => (await api(path)).json()

const nameOf = r => r.url.replace(/^https:\/\/github\.com\/|^upload:/, ''), uploaded = r => r.url.startsWith('upload:')
const busy = r => ['queued', 'running'].includes(r.status)
const codeLink = (text, path, start, end = start) => el('button', text, { type: 'button', className: 'link path', title: `Open ${path}`, onclick: () => openCode(path, start, end) })

// ---- Start page ----

const cards = new Map() // repo id -> its card, kept so that polling does not redraw every map
let poll

async function loadRepos() {
  clearTimeout(poll)
  repos = await getJson('/api/repos')
  document.body.classList.toggle('has-projects', repos.length > 0)
  $('projects').hidden = !repos.length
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
const add = url => adding(async () => { await api('/api/repos', { url }); $('url').value = ''; say('repo-status', '') })

const remove = r => confirm(`Remove ${nameOf(r)}? Its map and answers are deleted from this app. The original is not touched.`) && adding(async () => {
  const response = await fetch(`/api/repos/${r.id}`, { method: 'DELETE' })
  if (!response.ok) throw new Error((await response.json()).detail)
  cards.delete(r.id)
  say('repo-status', '')
})

// Sends a zip as it is, or the text files of a folder. files: [{ path, file }]
const upload = (name, files) => adding(async () => {
  say('repo-status', `Reading ${name}…`)
  const skip = new RegExp(rules.skip), zip = files.length === 1 && /\.zip$/i.test(files[0].path)
  if (!zip) files = files.filter(f => rules.endings.some(e => f.path.endsWith(e)) && !skip.test(f.path) && f.file.size <= rules.max_file_bytes)
  if (!files.length) throw new Error(`No code or text files were found in ${name}.`)
  if (files.reduce((sum, f) => sum + f.file.size, 0) > rules.max_bytes) throw new Error(`${name} is over the limit of ${rules.max_bytes / 1e6} MB.`)
  const body = zip ? files[0].file : JSON.stringify(Object.fromEntries(await Promise.all(files.map(async f => [f.path, await f.file.text()]))))
  const r = await fetch('/api/uploads?' + new URLSearchParams({ name: name.replace(/\.zip$/i, '') }), { method: 'PUT', headers: { 'Content-Type': zip ? 'application/zip' : 'application/json' }, body })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? 'The upload failed.')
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
  if (!next) { repo = null; return startStory() }
  stopStory()
  if (next.id !== repo?.id) await openRepo(next)
}

async function openRepo(next) {
  repo = next
  resetAnswer(); $('code').hidden = true; $('examples').hidden = false; $('question').value = ''; $('find').value = ''; $('matches').replaceChildren()
  $('name').textContent = nameOf(repo)
  $('size').textContent = ''
  if (window.DEMO) await openDemo(repo.id)
  const loaded = await getJson(`/api/repos/${next.id}/graph`)
  if (repo !== next) return // left again while it was loading
  graph = loaded
  $('size').textContent = `${repo.files} files, ${graph.links.length} connections between them`
  $('show-tests').checked = graph.files.every(f => TESTS.test(f.path))
  openTab('ask')
  drawGraph()
}

const withoutTests = files => files.filter(f => !TESTS.test(f.path))

function showMostUsed() {
  const top = map.nodes.toSorted((a, b) => b.users - a.users).slice(0, 8).filter(n => n.users)
  $('impact').replaceChildren(el('p', 'Click a file on the map, or search for a function, to see what depends on it.', { className: 'dim' }))
  if (!top.length) return
  $('impact').append(el('h2', 'Files the rest relies on most'), ...top.map(n => {
    const bar = el('i')
    bar.style.setProperty('--land', `var(--${map.landOf(n.country)})`)
    bar.style.setProperty('--share', n.users / top[0].users * 100 + '%')
    return el('button', '', { className: 'most', onclick: () => showImpact({ path: n.path }) }, el('span', n.label, { className: 'path' }), el('span', `${n.users} ${n.users === 1 ? 'file' : 'files'}`), bar)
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
async function showImpact({ path, symbol }) {
  openTab('impact')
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
  mark(marks, `Blue is ${name}. ` + (!files.size ? 'Nothing found depends on it.' : hidden === files.size ? 'Everything that depends on it is hidden.' : 'Red is what depends on it, paler with each step away.'))
  selected = { path, symbol }

  const direct = results.filter(r => r.steps === 1).length, inferred = results.filter(r => !r.confirmed).length
  const head = [el('h2', name.split('/').pop())]
  if (symbol) head.push(codeLink(`${symbol.path}:${symbol.start_line}`, symbol.path, symbol.start_line, symbol.end_line))
  else head.push(codeLink('Read this file', path))
  head.push(el('p', results.length ? `${direct} direct, ${results.length - direct} further away` : 'Nothing found that depends on this. Calls made through frameworks or dynamic code cannot be seen.'))
  if (inferred) head.push(el('p', `${inferred} inferred: a method with this name is called there, but on a value of unknown type, so it may be a different one.`, { className: 'dim' }))
  if (hidden) {
    const note = el('p', `${hidden === files.size ? hidden === 1 ? 'The only' : `All ${hidden}` : `${hidden} of the ${files.size}`} ${files.size === 1 ? 'file that depends on this is' : 'files that depend on this are'} missing from the map. `, { className: 'dim' })
    if ($('show-tests').checked) note.append(`It draws only the ${MAX_FILES} most connected files.`)
    else note.append(el('button', 'Show tests and examples', { className: 'link', onclick: () => $('show-tests').click() }))
    head.push(note)
  }
  $('impact').replaceChildren(...head, ...Object.entries(Object.groupBy(results, r => r.steps)).flatMap(([steps, group]) => impactGroup(+steps, group, strength(+steps), !!path)))
}

function impactGroup(steps, group, strength, wholeFiles) {
  const title = el('h3', steps === 1 ? `Uses it directly (${group.length})` : `${steps} steps away (${group.length})`)
  title.style.setProperty('--strength', strength)
  const how = r => wholeFiles ? (steps > 1 ? `uses ${r.uses}` : '') : `${r.symbol ?? 'File-level code'} uses ${r.uses}`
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
  sources = []
  say('status', '')
  for (const id of ['steps', 'answer', 'sources']) $(id).replaceChildren()
}

// Builds DOM nodes, never HTML strings: model output and repo code are untrusted.
function renderAnswer(text) {
  $('answer').replaceChildren(...text.split(/(```[\s\S]*?(?:```|$(?![\s\S]))|`[^`\n]+`|\*\*[^*\n]+\*\*|\[\d+(?:, ?\d+)*\]|^#+ .*$)/m).flatMap(part => {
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

function markCited(text) {
  const cited = [...text.matchAll(/\[(\d+(?:, ?\d+)*)\]/g)].flatMap(m => m[1].split(',')).map(n => sources[n - 1]?.path).filter(Boolean)
  if (!cited.length) return say('status', 'This answer cites no code, so treat it as a guess.', true)
  if (!cited.some(p => map.nodes.some(n => n.path === p))) return $('legend').textContent = 'The files cited in the answer are not on the map.'
  mark(new Map(cited.map(p => [p, { color: 'focus', strength: 1 }])), 'Blue files are cited in the answer.')
}

const STEPS = {
  search_code: a => `Searched for "${a.query}"`, read_file: a => `Read ${a.path} from line ${a.start_line ?? 1}`,
  find_usages: a => `Looked up what uses ${a.name}`, list_files: a => `Listed files matching "${a.text ?? ''}"`,
}

$('ask').onsubmit = async event => {
  event.preventDefault()
  const button = $('ask').querySelector('.row > button'), asked = repo
  let text = ''
  resetAnswer(); clearMarks()
  $('examples').hidden = true
  button.disabled = true; say('status', 'Searching the code…')
  try {
    const response = await api('/api/ask', { repo_id: repo.id, question: $('question').value, mode: $('ask').elements.mode.value })
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = '', finished = false
    for (let r; !(r = await reader.read()).done;) {
      if (repo !== asked) return reader.cancel() // switched to another project meanwhile
      const lines = (buffer + r.value).split('\n')
      buffer = lines.pop()
      for (const e of lines.map(line => JSON.parse(line))) {
        if (e.type === 'token') { text += e.text; renderAnswer(text); say('status', 'Answering…') }
        if (e.type === 'step') { text = ''; renderAnswer(''); $('steps').append(el('li', STEPS[e.tool]?.(e.args) ?? e.tool)); say('status', 'Exploring…') }
        if (e.type === 'sources') { sources = e.sources; renderSources() }
        if (e.type === 'error') throw new Error(e.message)
        if (e.type === 'done') { finished = true; say('status', `${window.DEMO ? 'Recorded answer, originally' : e.cached ? 'From cache' : 'Answered'} in ${(e.total_ms / 1000).toFixed(1)} s`) }
      }
    }
    if (!finished) throw new Error('The connection dropped before the answer finished.')
    markCited(text)
  } catch (e) { say('status', e.message, true) }
  finally { button.disabled = false }
  loadStats()
}

$('ask').onchange = () => $('mode-help').textContent = $('ask').elements.mode.value !== 'agent' ? 'One search, then an answer' : rules?.public ? 'Step by step, counts as 3' : 'Explores step by step'

async function loadStats() {
  const s = await getJson('/api/stats'), sec = ms => ms == null ? '–' : (ms / 1000).toFixed(1) + ' s'
  $('stats').textContent = s.requests ? `${s.requests} questions so far, ${s.cache_hit_percent}% from cache. First word after ${sec(s.first_token_p50_ms)} typically, ${sec(s.first_token_p95_ms)} for the slowest 5%.` : ''
}

// ---- Page ----

function openTab(name) {
  for (const t of ['ask', 'impact']) {
    $(`tab-${t}`).setAttribute('aria-selected', t === name)
    $(`tab-${t}`).tabIndex = t === name ? 0 : -1
    $(`${t}-view`).hidden = t !== name
  }
}
for (const [name, other] of [['ask', 'impact'], ['impact', 'ask']]) {
  $(`tab-${name}`).onclick = () => openTab(name)
  $(`tab-${name}`).onkeydown = e => { if (['ArrowLeft', 'ArrowRight'].includes(e.key)) { openTab(other); $(`tab-${other}`).focus() } }
}
function suggest(questions) {
  $('examples').replaceChildren(...questions.map(q => el('button', q, { onclick: () => { $('question').value = q; $('ask').requestSubmit() } })))
}
suggest(EXAMPLES)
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
function makeRoom() {
  const home = document.body.dataset.view === 'home', { height } = $('hero').getBoundingClientRect()
  if (home) $('world').style.height = height + 'px'; else $('world').style.height = ''
  flat.left = home ? narrow.matches ? 0 : innerWidth * .48 : narrow.matches ? 0 : 432
  if (world) {
    world.inset = !home ? narrow.matches ? { left: 0, top: 50, bottom: 110 } : { left: 432, top: 30, bottom: 60 } : narrow.matches ? { left: 0, top: $('intro').offsetTop + $('intro').offsetHeight, bottom: 70 } : { left: innerWidth * .46, top: 10, bottom: 90 }
    if (world.idle !== home) world.setIdle(home)
  }
  map.userMoved = false
  map.fit(false)
}
new ResizeObserver(makeRoom).observe($('hero'))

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
    if (storyPaused || document.hidden || !scenes.length || scrollY > innerHeight * .7) return mine.timer = setTimeout(next, 1000)
    const scene = scenes[Math.floor(turn / 2) % scenes.length], show = turn++ % 2 === 0
    map.mark(show ? scene[1] : null)
    $('story-text').replaceChildren(...show
      ? ['If ', el('strong', scene[0].split('/').pop()), ` changes: ${scene[2]} files use it directly, and `, el('strong', `${scene[1].size - 1 - scene[2]} more`), ' could follow.']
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
  const a = answers.find(a => a.question === body.question && a.mode === body.mode)
  const events = [...a.steps, { type: 'sources', sources: a.sources }, { type: 'token', text: a.text }, { type: 'done', total_ms: a.total_ms }]
  return new Response(events.map(e => JSON.stringify(e) + '\n').join(''))
}

async function openDemo(id) {
  const questions = [...new Set((await (await demoApi('/answers', { repo_id: id })).json()).map(a => a.question))]
  $('question').replaceChildren(...questions.map(q => el('option', q)))
  suggest(questions.slice(0, 5))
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
  rules = await getJson('/api/upload-rules')
  if (rules.public) $('privacy').textContent = `The code of projects you add, from GitHub too, is stored in an online database (Neon) and sent to an AI service (Cloudflare) to answer questions. Do not add secret code. Your projects are visible only in this browser and are deleted after ${rules.keep_days} days without a visit.`
}

loadRules().then(loadRepos).then(show).catch(e => say(window.DEMO ? 'note' : 'repo-status', e.message, true))
loadStats().catch(() => {})
