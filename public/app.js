const $ = id => document.getElementById(id)
const EXAMPLES = ['What does this project do?', 'Where does the program start?', 'How are errors handled?']
const TESTS = /(^|\/)(tests?|__tests__|examples?|benchmarks?|docs)\/|(^|\/)test_|[._](test|spec)\./
const MAP_LEGEND = 'Each dot is a file; bigger means more files use it. Lines join files that use each other, dashed when inferred.'

let repos = [], repo = null, graph = null, sources = []
const map = new DependencyMap($('map'), path => path ? showImpact({ path }) : clearMarks())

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

function githubUrl(path, start, end = start) {
  return `${repo.url}/blob/${repo.commit}/${path.split('/').map(encodeURIComponent).join('/')}#L${start}-L${end}`
}
const outside = { target: '_blank', rel: 'noopener' }

// ---- Repos ----

async function loadRepos() {
  repos = await getJson('/api/repos')
  const busy = r => ['queued', 'running'].includes(r.status), ready = repos.filter(r => r.commit)
  $('repos').replaceChildren(...repos.map(r => {
    const failed = r.status === 'failed'
    const note = busy(r) ? r.progress || 'Waiting' : failed ? r.progress : `${r.files} files`
    const update = el('button', 'Update', { className: 'quiet', disabled: busy(r), ariaLabel: 'Update ' + r.url, onclick: () => add(r.url) })
    return el('li', '', {}, el('div', '', {}, r.url.replace('https://github.com/', ''), el('p', note, { className: failed ? 'dim bad' : 'dim' })), update)
  }))
  $('repo').hidden = !ready.length
  $('repo').replaceChildren(...ready.map(r => el('option', r.url.replace('https://github.com/', ''), { value: r.id })))
  const current = ready.find(r => r.id === repo?.id) ?? ready[0]
  if (current) $('repo').value = current.id
  if (current && (current.id !== repo?.id || current.commit !== repo.commit)) await openRepo(current)
  if (!ready.length) {
    $('empty').hidden = false
    $('empty').textContent = repos.some(busy) ? 'Reading the code. The map appears when it is done.' : 'Add a GitHub repo to see its map.'
    if (!repos.length) $('repos-dialog').showModal()
  }
  if (repos.some(busy)) setTimeout(() => loadRepos().catch(e => say('repo-status', e.message, true)), 1000)
}

async function openRepo(next) {
  repo = next
  resetAnswer()
  graph = await getJson(`/api/repos/${repo.id}/graph`)
  $('impact').replaceChildren(el('p', 'Pick a file on the map, or search for a function, to see what depends on it.', { className: 'dim' }))
  $('show-tests').checked = graph.files.every(f => TESTS.test(f.path))
  drawGraph()
}

function drawGraph() {
  const files = graph.files.filter(f => $('show-tests').checked || !TESTS.test(f.path)), shown = new Set(files.map(f => f.id))
  graph.shownCycles = graph.cycles.filter(c => c.every(id => shown.has(id)))
  $('cycles').hidden = !graph.shownCycles.length
  $('cycles').textContent = `Circular imports: ${graph.shownCycles.length}`
  $('empty').hidden = files.length > 0
  $('empty').textContent = 'No dependencies found. The map covers Python and JavaScript files.'
  clearMarks()
  map.setData(files, graph.links)
}

async function add(url) {
  try { await api('/api/repos', { url }); $('url').value = ''; say('repo-status', ''); await loadRepos() }
  catch (e) { say('repo-status', e.message, true) }
}

// ---- Marks on the map ----

let selected = null // what the impact shown on the map is about
function mark(marks, legend) { selected = null; $('cycles').setAttribute('aria-pressed', 'false'); $('legend').textContent = legend; map.mark(marks) }
function clearMarks() { mark(null, graph?.files.length ? MAP_LEGEND : '') }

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
  mark(marks, `Blue is ${name}. ` + (!files.size ? 'Nothing found depends on it.' : hidden === files.size ? 'Everything that depends on it is hidden.' : 'Orange is what depends on it, paler with each step away.'))
  selected = { path, symbol }

  const direct = results.filter(r => r.steps === 1).length, inferred = results.filter(r => !r.confirmed).length
  const head = [el('h2', name)]
  if (symbol) head.push(el('a', `${symbol.path}:${symbol.start_line}`, { className: 'path', href: githubUrl(symbol.path, symbol.start_line, symbol.end_line), ...outside }))
  head.push(el('p', results.length ? `${direct} direct, ${results.length - direct} further away` : 'Nothing found that depends on this. Calls made through frameworks or dynamic code cannot be seen.'))
  if (inferred) head.push(el('p', `${inferred} inferred: a method with this name is called there, but on a value of unknown type, so it may be a different one.`, { className: 'dim' }))
  if (hidden) {
    const note = el('p', `${hidden === files.size ? `All ${hidden}` : `${hidden} of the ${files.size}`} files that depend on this are missing from the map. `, { className: 'dim' })
    if ($('show-tests').checked) note.append(`It draws only the ${MAX_FILES} most connected files.`)
    else note.append(el('button', 'Show tests and examples', { className: 'quiet', onclick: () => $('show-tests').click() }))
    head.push(note)
  }
  $('impact').replaceChildren(...head, ...Object.entries(Object.groupBy(results, r => r.steps)).flatMap(([steps, group]) => impactGroup(+steps, group, strength(+steps), !!path)))
}

function impactGroup(steps, group, strength, wholeFiles) {
  const title = el('h3', steps === 1 ? `Uses it directly (${group.length})` : `${steps} steps away (${group.length})`)
  title.style.setProperty('--strength', strength)
  const how = r => wholeFiles ? (steps > 1 ? `uses ${r.uses}` : '') : `${r.symbol ?? 'File-level code'} uses ${r.uses}`
  const list = el('ul'), row = r => el('li', '', {},
    el('a', `${r.path}:${r.line}`, { className: 'path', href: githubUrl(r.path, r.line), ...outside }),
    ...r.confirmed ? [] : [el('span', 'Inferred', { className: 'tag' })],
    el('div', how(r), { className: 'dim' }),
    el('code', r.code))
  list.append(...group.slice(0, 15).map(row))
  if (group.length <= 15) return [title, list]
  const more = el('button', `Show ${group.length - 15} more`, { className: 'quiet', onclick: () => { list.append(...group.slice(15).map(row)); more.remove() } })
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
      return s ? el('a', `[${n}]`, { href: githubUrl(s.path, s.start_line, s.end_line), title: s.path, ...outside }) : `[${n}]`
    })
    return part
  }))
}

function renderSources() {
  $('sources').replaceChildren(...sources.map((s, i) => el('details', '', {},
    el('summary', `[${i + 1}] ${s.path}:${s.start_line}-${s.end_line} `, { className: 'path' }, el('a', 'GitHub', { href: githubUrl(s.path, s.start_line, s.end_line), ...outside })),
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
  if (!repo) return say('status', 'Add a repo first, then wait until it has been read.', true)
  const button = $('ask').querySelector('button'), asked = repo
  let text = ''
  resetAnswer(); clearMarks()
  $('examples').hidden = true
  button.disabled = true; say('status', 'Searching the code…')
  try {
    const response = await api('/api/ask', { repo_id: repo.id, question: $('question').value, mode: $('ask').elements.mode.value })
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = '', finished = false
    for (let r; !(r = await reader.read()).done;) {
      if (repo !== asked) return reader.cancel() // switched to another repo meanwhile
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

$('ask').onchange = () => $('mode-help').textContent = $('ask').elements.mode.value === 'agent' ? 'Explores step by step' : 'One search, then an answer'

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
$('examples').append(...EXAMPLES.map(q => el('button', q, { className: 'quiet', onclick: () => { $('question').value = q; $('ask').requestSubmit() } })))
$('repo').onchange = () => openRepo(repos.find(r => r.id === +$('repo').value))
$('show-tests').onchange = () => {
  const again = selected
  drawGraph()
  if (again) showImpact(again)
}
$('fit').onclick = () => { map.userMoved = false; map.fit() }
$('manage').onclick = () => $('repos-dialog').showModal()
$('close').onclick = () => $('repos-dialog').close()
$('add').onsubmit = event => { event.preventDefault(); add($('url').value) }

// ---- Hosted demo: no server, so it replays what evals/build_demo.py saved ----

async function demoApi(path, body) {
  const load = name => demoApi[name] ??= fetch(`${name}.json`).then(r => r.json())
  const { repo, graph, symbols, answers } = await load('demo'), url = new URL(path, location), q = url.searchParams
  if (body) {
    const a = answers.find(a => a.question === body.question && a.mode === body.mode)
    const events = [...a.steps, { type: 'sources', sources: a.sources }, { type: 'token', text: a.text }, { type: 'done', total_ms: a.total_ms }]
    return new Response(events.map(e => JSON.stringify(e) + '\n').join(''))
  }
  if (path === '/api/repos') return Response.json([repo])
  if (path === '/api/stats') return Response.json({ requests: 0 })
  if (url.pathname.endsWith('/graph')) return Response.json(graph)
  if (url.pathname.endsWith('/symbols')) return Response.json(symbols.filter(s => s.qualname.toLowerCase().includes(q.get('q').toLowerCase())).sort((a, b) => a.qualname.length - b.qualname.length).slice(0, 20))
  return Response.json((await load('impact'))[q.get('path') ?? q.get('symbol_id')] ?? [])
}

async function setUpDemo() {
  const { answers } = await demoApi.demo, questions = [...new Set(answers.map(a => a.question))]
  $('question').replaceWith(el('select', '', { id: 'question', ariaLabel: 'Question' }, ...questions.map(q => el('option', q))))
  $('manage').hidden = $('examples').hidden = true
  $('note').hidden = false
  $('note').textContent = window.DEMO
}

loadRepos().then(() => window.DEMO && setUpDemo()).catch(e => say('status', e.message, true))
loadStats().catch(() => {})
