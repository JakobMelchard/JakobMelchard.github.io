import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const reposSource = readFileSync(`${import.meta.dirname}/../assets/repos.js`, 'utf8')
const navSource = readFileSync(`${import.meta.dirname}/../assets/keyboard-nav.js`, 'utf8')

class Element {
  constructor(tag, children = []) {
    this.tag = tag
    this.children = children
    for (const child of children) child.parent = this

    const classes = new Set()
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    }
  }

  closest(tag) {
    return this.tag === tag ? this : (this.parent?.closest(tag) ?? null)
  }

  querySelector(tag) {
    return this.children.find((child) => child.tag === tag) ?? null
  }

  scrollIntoView() {}
}

class TableRow extends Element {
  constructor() {
    const links = [new Element('a', [new Element('img')]), new Element('a')]
    super('tr', [new Element('td', [links[0]]), new Element('td', [links[1]]), new Element('td')])
    this.links = links
  }

  cloneNode(deep) {
    assert.equal(deep, true)
    return new TableRow()
  }

  querySelectorAll(selector) {
    assert.equal(selector, 'a')
    return this.links
  }

  querySelector(selector) {
    assert.equal(selector, '.col-desc')
    return this.children[2]
  }
}

class TextControl {
  value = ''

  constructor(document) {
    this.document = document
  }

  focus() {
    this.document.activeElement = this
  }

  blur() {
    this.document.activeElement = this.document.body
  }
}

class Input extends TextControl {}
class TextArea extends TextControl {}

const makeDom = () => {
  const body = new Element('body')
  body.dataset = { user: 'Example', docs: 'https://docs.example.com', skip: 'ignored also-ignored' }
  const list = {
    children: [],
    innerHTML: '',
    renders: 0,
    replaceChildren(...rows) {
      this.children = rows
      this.innerHTML = ''
      this.renders++
    },
  }
  const documentEvents = new Map()
  const inputEvents = new Map()
  const template = { content: { firstElementChild: new TableRow() } }
  const document = {
    body,
    activeElement: body,
    getElementById: (id) => ({ repos: list, filter: input, row: template })[id],
    addEventListener: (type, listener) => documentEvents.set(type, listener),
    querySelectorAll(selector) {
      if (selector === 'tbody tr') return list.children
      assert.equal(selector, '.nav-active')
      return list.children.flatMap((row) =>
        row.children.filter((cell) => cell.classList.contains('nav-active')),
      )
    },
  }
  const input = new Input(document)
  input.addEventListener = (type, listener) => inputEvents.set(type, listener)
  return {
    document,
    list,
    input,
    enterFilter(value) {
      input.value = value
      inputEvents.get('input')()
    },
    keydown(key, modifiers = {}) {
      let prevented = false
      documentEvents.get('keydown')({
        key,
        target: document.activeElement,
        ...modifiers,
        preventDefault: () => (prevented = true),
      })
      return prevented
    },
    click: (target) => documentEvents.get('click')({ target }),
  }
}

const now = 10_000_000
const ttl = 60 * 60 * 1000
const cacheKey = 'repos:Example:ignored also-ignored'
const repo = (name, overrides = {}) => ({
  name,
  description: null,
  has_pages: false,
  fork: false,
  archived: false,
  private: false,
  ...overrides,
})
const cacheEntry = (at, ...repos) => JSON.stringify({ at, repos })

const loadRepos = ({ cache, pages = [[]], status = 200, blocked = false } = {}) => {
  const dom = makeDom()
  const calls = []
  const reads = []
  const writes = []
  const storage = new Map([[cacheKey, cache]])
  // The script's final if statement returns the fetch chain on a cache miss or stale hit.
  const settled = runInNewContext(
    reposSource,
    {
      document: dom.document,
      localStorage: {
        getItem(key) {
          reads.push(key)
          if (blocked) throw new Error('storage blocked')
          return storage.get(key) ?? null
        },
        setItem(key, value) {
          writes.push(key)
          if (blocked) throw new Error('storage blocked')
          storage.set(key, value)
        },
      },
      Date: { now: () => now },
      AbortSignal: { timeout: () => ({}) },
      fetch: async (url) => {
        const batch = pages[calls.length]
        calls.push(url)
        return { ok: status === 200, status, json: async () => batch }
      },
    },
    { filename: 'assets/repos.js' },
  )

  return {
    ...dom,
    calls,
    reads,
    writes,
    storage,
    settled,
    names: () => dom.list.children.map((row) => row.links[1].textContent),
  }
}

test('repo filter matches a case-insensitive subsequence in order', () => {
  const site = loadRepos({
    cache: cacheEntry(now, repo('Alpha-Beta'), repo('Beta-Alpha')),
  })

  site.enterFilter('aPB')
  assert.deepEqual(site.names(), ['Alpha-Beta'])
  site.enterFilter('z')
  assert.deepEqual(site.names(), [])
  site.enterFilter('')
  assert.deepEqual(site.names(), ['Alpha-Beta', 'Beta-Alpha'])
})

test('repo list excludes hidden repos, sorts names and links to GitHub or Pages', async () => {
  const site = loadRepos({
    pages: [
      [
        repo('zeta'),
        repo('private', { private: true }),
        repo('ignored'),
        repo('Example.GitHub.io', { has_pages: true }),
        repo('archived', { archived: true }),
        repo('also-ignored'),
        repo('alpha guide', { has_pages: true }),
        repo('fork', { fork: true }),
      ],
    ],
  })
  await site.settled

  assert.deepEqual(site.names(), ['alpha guide', 'Example.GitHub.io', 'zeta'])
  assert.deepEqual(
    site.list.children.map((row) => row.links.map((link) => link.href)),
    [
      ['https://github.com/Example/alpha%20guide', 'https://docs.example.com/alpha%20guide'],
      ['https://github.com/Example/Example.GitHub.io', 'https://docs.example.com/'],
      ['https://github.com/Example/zeta', 'https://github.com/Example/zeta'],
    ],
  )
})

test('repo rows render the description as text and leave missing descriptions empty', async () => {
  const site = loadRepos({
    pages: [[repo('described', { description: 'A repo' }), repo('undescribed')]],
  })
  await site.settled

  assert.deepEqual(
    site.list.children.map((row) => row.querySelector('.col-desc').textContent),
    ['A repo', ''],
  )
})

test('fresh cache uses the user and skip key, renders synchronously and skips fetch', async () => {
  const site = loadRepos({ cache: cacheEntry(now - ttl + 1, repo('cached')) })

  assert.deepEqual(site.reads, [cacheKey])
  assert.deepEqual(site.names(), ['cached'])
  await site.settled
  assert.deepEqual(site.calls, [])
  assert.deepEqual(site.writes, [])
})

test('stale cache renders immediately and is replaced by a fresh fetch', async () => {
  const fresh = repo('fresh')
  const site = loadRepos({ cache: cacheEntry(now - ttl - 1, repo('stale')), pages: [[fresh]] })

  assert.deepEqual(site.names(), ['stale'])
  await site.settled
  assert.deepEqual(site.names(), ['fresh'])
  assert.equal(site.calls.length, 1)
  assert.deepEqual(site.writes, [cacheKey])
  assert.deepEqual(JSON.parse(site.storage.get(cacheKey)), { at: now, repos: [fresh] })
})

for (const [label, cache] of [
  ['non-finite timestamp', '{"at":1e309,"repos":[{"name":"cached"}]}'],
  ['non-array repos', JSON.stringify({ at: now, repos: { name: 'cached' } })],
  ['non-string repo name', cacheEntry(now, repo('cached'), { name: 7 })],
  ['missing repo name', cacheEntry(now, repo('cached'), {})],
  ['corrupt JSON', '{"at":'],
]) {
  test(`cache with ${label} is a miss`, async () => {
    const site = loadRepos({ cache, pages: [[repo('fetched')]] })

    assert.equal(site.list.renders, 0)
    await site.settled
    assert.deepEqual(site.names(), ['fetched'])
    assert.equal(site.calls.length, 1)
  })
}

test('blocked storage is a cache miss and still renders fetched repos', async () => {
  const site = loadRepos({ blocked: true, pages: [[repo('fetched')]] })

  await site.settled
  assert.deepEqual(site.reads, [cacheKey])
  assert.deepEqual(site.writes, [cacheKey])
  assert.equal(site.storage.get(cacheKey), undefined)
  assert.deepEqual(site.names(), ['fetched'])
})

test('fetch follows a full page and stops at the next short page', async () => {
  const first = Array.from({ length: 100 }, (_, i) => repo(`repo-${String(i).padStart(3, '0')}`))
  const second = [repo('repo-100'), repo('repo-101')]
  const site = loadRepos({ pages: [first, second] })
  await site.settled

  const url = 'https://api.github.com/users/Example/repos?sort=full_name&per_page=100&type=owner'
  assert.deepEqual(site.calls, [`${url}&page=1`, `${url}&page=2`])
  assert.deepEqual(
    site.names(),
    [...first, ...second].map((r) => r.name),
  )
})

test('filter input leaves the empty list alone and applies when repos arrive', async () => {
  const site = loadRepos({ pages: [[repo('alpha'), repo('beta')]] })

  site.enterFilter('bt')
  assert.equal(site.list.renders, 0)
  await site.settled
  assert.deepEqual(site.names(), ['beta'])
})

for (const [status, message] of [
  [403, 'GitHub rate limit reached, try again later'],
  [500, 'failed to load repos'],
]) {
  test(`fetch status ${status} renders an error without a cache`, async () => {
    const site = loadRepos({ status })
    await site.settled

    assert.equal(site.list.innerHTML, `<tr><td colspan="3">${message}</td></tr>`)
  })

  test(`fetch status ${status} preserves the stale cached list`, async () => {
    const site = loadRepos({ status, cache: cacheEntry(now - ttl - 1, repo('cached')) })
    await site.settled

    assert.equal(site.calls.length, 1)
    assert.deepEqual(site.names(), ['cached'])
    assert.equal(site.list.innerHTML, '')
    assert.deepEqual(site.writes, [])
  })
}

const loadNav = () => {
  const dom = makeDom()
  const rows = Array.from({ length: 3 }, (_, r) => {
    const row = new TableRow()
    row.links[0].href = `https://github.com/Example/repo-${r}`
    row.links[1].href = `https://docs.example.com/repo-${r}`
    return row
  })
  dom.list.replaceChildren(...rows)
  const opened = []
  runInNewContext(
    navSource,
    {
      document: dom.document,
      window: { open: (...args) => opened.push(args) },
      Element,
      HTMLTableRowElement: TableRow,
      HTMLInputElement: Input,
      HTMLTextAreaElement: TextArea,
    },
    { filename: 'assets/keyboard-nav.js' },
  )

  return {
    ...dom,
    rows,
    opened,
    expectCell(r, c) {
      assert.deepEqual(dom.document.querySelectorAll('.nav-active'), [rows[r].children[c]])
    },
  }
}

test('row navigation wraps in both directions with letters and arrow keys', () => {
  const nav = loadNav()
  for (const [key, row] of [
    ['j', 0],
    ['k', 2],
    ['ArrowDown', 0],
    ['ArrowUp', 2],
    ['j', 0],
    ['ArrowDown', 1],
    ['k', 0],
  ]) {
    assert.equal(nav.keydown(key), true)
    nav.expectCell(row, 1)
  }
})

test('moving up before any row is selected starts at the last row', () => {
  for (const key of ['k', 'ArrowUp']) {
    const nav = loadNav()
    assert.equal(nav.keydown(key), true)
    nav.expectCell(nav.rows.length - 1, 1)
  }
})

test('column navigation clamps to the two links with letters and arrow keys', () => {
  const nav = loadNav()
  nav.keydown('j')

  for (const [key, col] of [
    ['l', 1],
    ['h', 0],
    ['ArrowLeft', 0],
    ['ArrowRight', 1],
    ['l', 1],
    ['ArrowLeft', 0],
    ['h', 0],
    ['l', 1],
    ['ArrowRight', 1],
  ]) {
    assert.equal(nav.keydown(key), true)
    nav.expectCell(0, col)
  }
})

test('slash focuses the filter and Escape blurs it or clears the highlight', () => {
  const nav = loadNav()
  nav.keydown('j')

  assert.equal(nav.keydown('/'), true)
  assert.equal(nav.document.activeElement, nav.input)
  nav.keydown('Escape')
  assert.equal(nav.document.activeElement, nav.document.body)
  nav.expectCell(0, 1)

  nav.keydown('Escape')
  assert.deepEqual(nav.document.querySelectorAll('.nav-active'), [])
  nav.keydown('Enter')
  assert.deepEqual(nav.opened, [])
})

test('clicking a row link highlights its cell and Enter opens that link', () => {
  const nav = loadNav()
  nav.keydown('j')

  const link = nav.rows[2].links[0]
  nav.click(link.children[0])
  nav.expectCell(2, 0)

  assert.equal(nav.keydown('Enter'), true)
  assert.deepEqual(nav.opened, [[link.href, '_blank']])

  nav.click(nav.rows[1].links[1])
  nav.expectCell(1, 1)
})

test('navigation shortcuts are ignored when an input or textarea has focus', () => {
  const nav = loadNav()
  nav.keydown('j')

  for (const control of [nav.input, new TextArea(nav.document)]) {
    control.focus()
    for (const key of ['j', 'h', 'Enter', '/']) assert.equal(nav.keydown(key), false)
    assert.equal(nav.document.activeElement, control)
    nav.expectCell(0, 1)
  }
  assert.deepEqual(nav.opened, [])
})

test('navigation shortcuts are ignored with either platform modifier', () => {
  const nav = loadNav()
  nav.keydown('j')

  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
    for (const key of ['j', 'h', 'Enter', '/']) {
      assert.equal(nav.keydown(key, modifiers), false)
    }
    assert.equal(nav.document.activeElement, nav.document.body)
    nav.expectCell(0, 1)
  }
  assert.deepEqual(nav.opened, [])
})
