const LOCATION_ALIAS_GROUPS: string[][] = [
  [
    'jogja',
    'yogya',
    'yogyakarta',
    'diy',
    'daerah istimewa yogyakarta',
    'sleman',
    'bantul',
    'kulon progo',
    'kulonprogo',
    'gunungkidul',
    'gunung kidul',
    'umbulharjo',
    'kotagede',
    'malioboro',
    'kridosono',
    'jec',
    'jogja expo',
    'ust',
    'ugm',
    'uny',
    'uii',
    'uad',
    'upn',
    'amikom',
    'umy',
    'atmajaya',
    'sanata dharma'
  ],
  [
    'jakarta',
    'jkt',
    'dki',
    'dki jakarta',
    'jaksel',
    'jakpus',
    'jakbar',
    'jaktim',
    'jakut',
    'jakarta selatan',
    'jakarta pusat',
    'jakarta barat',
    'jakarta timur',
    'jakarta utara',
    'senayan',
    'gbk',
    'kemayoran',
    'jiexpo',
    'scbd',
    'sudirman',
    'kuningan',
    'menteng',
    'pik',
    'ancol',
    'ice bsd'
  ],
  ['bandung', 'bdg', 'cimahi', 'lembang', 'dago', 'cibiru', 'itb', 'unpad', 'telkom', 'sabuga'],
  ['surabaya', 'sby', 'sidoarjo', 'gresik', 'its', 'unair', 'grand city'],
  ['semarang', 'smg', 'undip', 'unnes', 'simpang lima'],
  ['solo', 'surakarta', 'uns', 'ums', 'manahan'],
  ['malang', 'mlg', 'batu', 'ub', 'brawijaya', 'umm'],
  ['bali', 'denpasar', 'badung', 'kuta', 'seminyak', 'canggu', 'ubud', 'nusa dua', 'sanur', 'jimbaran'],
  ['tangerang', 'tng', 'tangsel', 'bsd', 'serpong', 'bintaro'],
  ['depok', 'ui', 'margonda'],
  ['bekasi', 'bks', 'cikarang'],
  ['bogor', 'bgr', 'ipb', 'sentul'],
  ['medan', 'mdn', 'usu'],
  ['makassar', 'mks', 'unhas'],
  ['palembang', 'plg', 'unsri'],
  ['online', 'daring', 'zoom', 'virtual', 'webinar', 'live stream', 'livestream', 'hybrid']
]

const STOP_WORDS = new Set([
  'di',
  'ke',
  'dari',
  'event',
  'acara',
  'tiket',
  'cari',
  'yang',
  'dan',
  'atau',
  'untuk',
  'kota',
  'daerah',
  'wilayah',
  'area'
])

function normalizeText(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function expandLocationTerms(raw: string): string[] {
  const clean = normalizeText(raw)
  if (!clean) return []
  const terms = new Set<string>([clean])
  for (const group of LOCATION_ALIAS_GROUPS) {
    if (group.some((alias) => alias === clean || (clean.length >= 3 && alias.includes(clean)))) {
      for (const alias of group) terms.add(alias)
    }
  }
  return Array.from(terms)
}

export function buildEventSearchHaystack(evt: any) {
  const title = normalizeText(`${evt?.title || ''} ${evt?.slug || ''}`)
  const speakersList = Array.isArray(evt?.speakers) ? evt.speakers : []
  const speakers = normalizeText(
    speakersList.map((s: any) => `${s?.name || ''} ${s?.role_title || ''} ${s?.topic || ''} ${s?.type || ''}`).join(' ')
  )
  const location = normalizeText(`${evt?.location_name || ''} ${evt?.address || ''} ${evt?.location_type || ''}`)

  const ticketList = Array.isArray(evt?.ticket_types) ? evt.ticket_types : Array.isArray(evt?.ticketTypes) ? evt.ticketTypes : []
  const hasFree = !ticketList.length || ticketList.some((t: any) => Number(t?.price || 0) === 0)
  const ticketText = ticketList.map((t: any) => `${t?.name || ''} ${t?.description || ''}`).join(' ')

  const scheduleList = Array.isArray(evt?.schedules) ? evt.schedules : []
  const scheduleText = scheduleList
    .map((sc: any) => `${sc?.title || ''} ${sc?.track || ''} ${sc?.pic || ''} ${sc?.location || ''} ${sc?.description || ''}`)
    .join(' ')

  const meta = normalizeText(
    [
      evt?.category || '',
      evt?.organization?.name || '',
      evt?.organization?.description || '',
      evt?.description || '',
      evt?.terms || '',
      ticketText,
      hasFree ? 'gratis free' : '',
      scheduleText
    ].join(' ')
  )

  return { title, speakers, location, meta }
}

const shortTermRegexCache = new Map<string, RegExp>()

function includesTerm(haystackText: string, term: string): boolean {
  if (!haystackText || !term) return false
  if (term.length <= 3) {
    let rx = shortTermRegexCache.get(term)
    if (!rx) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      rx = new RegExp(`(^|\\s|-)${escaped}(\\s|-|$)`)
      if (shortTermRegexCache.size > 500) shortTermRegexCache.clear()
      shortTermRegexCache.set(term, rx)
    }
    return rx.test(haystackText)
  }
  return haystackText.includes(term)
}

export function matchesLocationFilter(evt: any, locationQuery: string): boolean {
  const clean = normalizeText(locationQuery)
  if (!clean) return true
  const { title, location, meta } = buildEventSearchHaystack(evt)
  const expanded = expandLocationTerms(clean)
  return expanded.some(
    (alias) => includesTerm(location, alias) || includesTerm(title, alias) || includesTerm(meta, alias)
  )
}

export function scoreEventForQuery(evt: any, q: string): number {
  const normalizedQ = normalizeText(String(q || '').slice(0, 100))
  if (!normalizedQ) return 1

  const rawTokens = normalizedQ.split(' ').filter(Boolean).slice(0, 10)
  const meaningful = rawTokens.filter((t) => !STOP_WORDS.has(t))
  const tokens = meaningful.length ? meaningful : rawTokens

  const { title, speakers, location, meta } = buildEventSearchHaystack(evt)
  let score = 0

  if (title.includes(normalizedQ)) score += 100
  if (speakers.includes(normalizedQ)) score += 85

  for (const token of tokens) {
    const expanded = expandLocationTerms(token)
    let tokenMatched = false

    if (includesTerm(title, token)) {
      score += 40
      tokenMatched = true
    }
    if (includesTerm(speakers, token)) {
      score += 80
      tokenMatched = true
    }
    if (expanded.some((alias) => includesTerm(location, alias))) {
      score += 30
      tokenMatched = true
    }
    if (expanded.some((alias) => includesTerm(meta, alias) || includesTerm(title, alias))) {
      score += 15
      tokenMatched = true
    }

    if (!tokenMatched) return 0
  }

  return score
}

export function filterEventsByDeepSearch(
  events: any[],
  { q = '', location = '' }: { q?: string; location?: string } = {}
): any[] {
  let result = Array.isArray(events) ? [...events] : []
  if (String(location || '').trim()) {
    result = result.filter((evt) => matchesLocationFilter(evt, String(location)))
  }
  if (String(q || '').trim()) {
    const scored = result
      .map((evt, idx) => ({ evt, idx, score: scoreEventForQuery(evt, String(q)) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
    return scored.map((item) => item.evt)
  }
  return result
}
