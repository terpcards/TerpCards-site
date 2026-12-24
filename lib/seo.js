// Pages search engines can read: the front page with your cards already in it, one page per
// category (/cards, /cards/football, /cards/baltimore-ravens, ...) and the sitemap.
// Everything here is built from the saved copy of your eBay listings, so it's always current.

const ORIGIN = 'https://terp.cards';
export const HOME_TILES = 24;  // same as perPage in public/app.js
const PER_PAGE = 48;
const LINK_MIN = 6;   // a team or set gets linked and listed in the sitemap at this many cards
const INDEX_MIN = 4;  // under this many cards, search engines are asked to skip the page

// ---------- Categories ----------
// To add one, copy a line: the address (/cards/<slug>), the name, and which cards belong in it.
// `about` is the sentence at the top of its page.

const GRADED = /\b(?:PSA|BGS|BVG|SGC|CGC|CSG|TAG|HGA|Beckett)\b[\s#:(]*(?:(?:CGC|gem|mint|mt|nm|pristine|authentic|auth)\b[\s)-]*)*(?:10|[1-9](?:\.5)?)(?![\d.])|\b(?:PSA|BGS|SGC|CGC)\s+auth/i;
const AUTO = /\b(?:auto|autos|autograph|autographs|autographed|signed)\b/i;
const ROOKIE = /\b(?:rc|rookie|rookies|rpa|xrc)\b/i;
const NON_SPORT = /\b(?:disney|spongebob|marvel|star wars|pokemon|pokémon|dragon ball|twilight zone|deadpool)\b/i;

const MAIN = [
  { slug: 'football', name: 'Football cards', test: (i) => i.sport === 'Football',
    about: 'NFL cards from vintage Topps to current Prizm and Topps Chrome, with rookies, autographs, low-numbered parallels and PSA slabs.' },
  { slug: 'basketball', name: 'Basketball cards', test: (i) => i.sport === 'Basketball',
    about: 'NBA and WNBA cards, from 1990s inserts and Topps Chrome refractors to current Prizm, Select and Topps Chrome.' },
  { slug: 'baseball', name: 'Baseball cards', test: (i) => i.sport === 'Baseball',
    about: 'MLB cards and prospects, including Topps Chrome, Bowman Chrome, Topps Tokyo Series and older stars.' },
  { slug: 'formula-1', name: 'Formula 1 cards', test: (i) => i.sport === 'Auto Racing',
    about: 'Topps Chrome F1 and Topps Finest Formula 1 cards: drivers, teams, helmets and numbered refractors.' },
  { slug: 'graded', name: 'Graded cards', test: (i) => i.graded,
    about: 'Cards already graded and slabbed by PSA, BGS, SGC or CGC. The grade is in each title.' },
  { slug: 'psa-10', name: 'PSA 10 cards', test: (i) => /\bPSA\s*(?:gem\s*(?:mint|mt)\s*)?10\b/i.test(i.title),
    about: 'Gem Mint PSA 10 slabs across football, basketball, baseball and more.' },
  { slug: 'rookie-cards', name: 'Rookie cards', test: (i) => i.sport && ROOKIE.test(i.title),
    about: 'Rookie cards of current players and past stars, raw and graded, including rookie autographs and patch autos.' },
  { slug: 'autographs', name: 'Autographed cards', test: (i) => i.sport && AUTO.test(i.title),
    about: 'Autographed sports cards, including rookie autos, patch autos and signed cards of retired greats.' },
  { slug: 'disney-pokemon-non-sport', name: 'Disney, Pokémon and non-sport cards', test: (i) => !i.sport && NON_SPORT.test(i.title),
    about: 'Topps Chrome Disney and SpongeBob, Pokémon, Dragon Ball, Marvel and other cards outside sports.' },
];

const SETS = [
  ['topps-chrome', 'Topps Chrome', /\btopps\b.*\bchrome\b|\bchrome\b.*\btopps\b/i, /\bbowman\b/i],
  ['panini-prizm', 'Panini Prizm', /\bpanini\b(?: \d{4}(?:-\d\d)?)? prizm\b/i],
  ['panini-select', 'Panini Select', /\bpanini\b(?: \d{4}(?:-\d\d)?)? select\b/i],
  ['donruss-optic', 'Donruss Optic', /\bdonruss optic\b/i],
  ['bowman-chrome', 'Bowman Chrome', /\bbowman\b.*\bchrome\b/i],
].map(([slug, name, yes, no]) => ({
  slug, name: `${name} cards`, group: 'set', short: name, test: (i) => i.sport && yes.test(i.title) && !(no && no.test(i.title)),
  about: `${name} singles: base cards, refractors, parallels and autographs.`,
}));

// Team pages: the team's nickname in the title, within that sport (so the San Francisco Giants
// and New York Giants don't mix).
const TEAMS = {
  Football: ['Arizona Cardinals', 'Atlanta Falcons', 'Baltimore Ravens', 'Buffalo Bills', 'Carolina Panthers', 'Chicago Bears', 'Cincinnati Bengals', 'Cleveland Browns', 'Dallas Cowboys', 'Denver Broncos', 'Detroit Lions', 'Green Bay Packers', 'Houston Texans', 'Indianapolis Colts', 'Jacksonville Jaguars', 'Kansas City Chiefs', 'Las Vegas Raiders', 'Los Angeles Chargers', 'Los Angeles Rams', 'Miami Dolphins', 'Minnesota Vikings', 'New England Patriots', 'New Orleans Saints', 'New York Giants', 'New York Jets', 'Philadelphia Eagles', 'Pittsburgh Steelers', 'San Francisco 49ers', 'Seattle Seahawks', 'Tampa Bay Buccaneers', 'Tennessee Titans', 'Washington Commanders'],
  Basketball: ['Atlanta Hawks', 'Boston Celtics', 'Chicago Bulls', 'Dallas Mavericks', 'Denver Nuggets', 'Golden State Warriors', 'Houston Rockets', 'Los Angeles Lakers', 'Miami Heat', 'Milwaukee Bucks', 'Minnesota Timberwolves', 'New York Knicks', 'Oklahoma City Thunder', 'Philadelphia 76ers', 'San Antonio Spurs', 'Washington Wizards'],
  Baseball: ['Atlanta Braves', 'Baltimore Orioles', 'Boston Red Sox', 'Chicago Cubs', 'Los Angeles Dodgers', 'New York Mets', 'New York Yankees', 'Philadelphia Phillies', 'Seattle Mariners', 'Washington Nationals'],
};
const TEAM_PAGES = Object.entries(TEAMS).flatMap(([sport, names]) => names.map((team) => {
  const nickname = team === 'Boston Red Sox' ? 'Red Sox' : team.split(' ').pop();
  const re = new RegExp(`\\b${nickname}\\b`, 'i');
  return {
    slug: team.toLowerCase().replace(/ /g, '-'), name: `${team} cards`, group: 'team', sport, short: team,
    test: (i) => i.sport === sport && re.test(i.title),
    about: `${team} ${sport.toLowerCase()} cards: singles, rookies, autographs and numbered parallels.`,
  };
}));

const ALL = { slug: '', name: 'Sports cards', test: () => true,
  about: 'Every card TerpCards has listed right now: football, basketball, baseball, Formula 1, and some Disney and Pokémon too.' };
const CATEGORIES = [...MAIN, ...SETS, ...TEAM_PAGES];

// Sorts the saved listings into categories. Done once per saved copy, not on every visit.
let built = null; // { savedAt, catalog }
export function catalogFor(copy) {
  if (built && built.savedAt === copy.savedAt) return built.catalog;
  const data = JSON.parse(copy.body);
  const items = (data.items || []).map((i) => ({ ...i, graded: i.condition === 'Graded' || GRADED.test(i.title) }));
  const bySlug = new Map([['', { ...ALL, items }]]);
  for (const c of CATEGORIES) bySlug.set(c.slug, { ...c, items: items.filter(c.test) });
  const catalog = { items, bySlug, feedback: data.feedback, updatedAt: data.updatedAt };
  built = { savedAt: copy.savedAt, catalog };
  return catalog;
}

const linked = (catalog, group) => [...catalog.bySlug.values()]
  .filter((c) => c.slug && c.group === group && c.items.length >= (group ? LINK_MIN : INDEX_MIN))
  .sort((a, b) => (group ? b.items.length - a.items.length : 0));

// ---------- HTML pieces ----------

const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pathOf = (slug) => (slug ? `/cards/${slug}` : '/cards');
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
const shownPrice = (i) => (i.isAuction && i.currentBid ? i.currentBid : i.price);

function money(m) {
  const digits = Number.isInteger(m.value) ? 0 : 2;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: m.currency || 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(m.value);
}

function photo(url) {
  const m = String(url).match(/^https:\/\/i\.ebayimg\.com(\/images\/g\/.+)$/);
  return m ? `/api/img${m[1]}` : url;
}

// Same markup as tile() in public/app.js, so the page looks the same before and after it loads.
function tile(i, n) {
  const price = shownPrice(i);
  const meta = [
    i.isAuction ? (i.bidCount ? plural(i.bidCount, 'bid') : 'No bids yet') : i.acceptsOffers && 'or Best Offer',
    i.shipping && (i.shipping.value === 0 ? 'Free shipping' : `+${money(i.shipping)} ship`),
  ].filter(Boolean).join(', ');
  const kind = i.isAuction
    ? '<span class="kind kind-auction">Auction</span>'
    : '<span class="kind kind-bin" title="Buy It Now"><span class="kind-long">Buy It Now</span><span class="kind-short" aria-hidden="true">BIN</span></span>';
  const img = i.image
    ? `<img src="${esc(photo(i.image))}" alt="${esc(i.title)}"${n < 4 ? '' : ' loading="lazy"'} decoding="async">`
    : '<span class="tile-photo-empty">Photo on eBay</span>';
  const id = String(i.id).split('|')[1] || i.id;
  return `<li class="tile"><div class="tile-card"><a class="tile-link" href="${esc(i.url)}" target="_blank" rel="noopener">` +
    `<div class="tile-photo">${img}</div><div class="tile-info"><div class="tile-row"><span class="tile-price">${price ? money(price) : ''}</span>${kind}</div>` +
    `<p class="tile-title">${esc(i.title)}</p><span class="tile-meta">${esc(meta)}</span></div></a>` +
    `<a class="tile-offer" href="/#offer=${esc(id)}" aria-label="Make an offer on ${esc(i.title)}"><span class="offer-long">Make an offer</span><span class="offer-short">Offer</span></a></div></li>`;
}

const chips = (list, current) => list.map((c) =>
  `<li><a class="cat-link" href="${pathOf(c.slug)}"${c.slug === current ? ' aria-current="page"' : ''}>${esc(c.name)} <span class="cat-count">${c.items.length}</span></a></li>`).join('');

function categoryNav(catalog, current, part = 'all') {
  const row = (title, list) => (list.length ? `<h3 class="cats-title">${title}</h3><ul class="cats-list">${chips(list, current)}</ul>` : '');
  const main = row('Shop by category', [catalog.bySlug.get(''), ...linked(catalog)].map((c) => (c.slug ? c : { ...c, name: 'All cards' })));
  if (part === 'main') return main;
  // Teams and sets: plain links in columns, teams in A-Z order under their sport.
  const column = (title, list) => (list.length ? `<div class="dir-group"><h3 class="dir-title">${title}</h3><ul class="dir-list">${list.map((c) =>
    `<li><a class="dir-link" href="${pathOf(c.slug)}"${c.slug === current ? ' aria-current="page"' : ''}>${esc(c.short)}</a></li>`).join('')}</ul></div>` : '');
  const teams = linked(catalog, 'team').sort((a, b) => a.short.localeCompare(b.short));
  return (part === 'all' ? main : '') + '<div class="dir">' +
    Object.keys(TEAMS).map((sport) => column(`${sport} teams`, teams.filter((t) => t.sport === sport))).join('') +
    column('Popular sets', linked(catalog, 'set')) + '</div>';
}

// ---------- The front page ----------
// public/index.html has three marker comments; your newest cards and the category links go there.

export function renderHome(html, catalog) {
  const newest = catalog.items.slice(0, HOME_TILES);
  if (!newest.length) return html;
  return html
    .replace('<!--cats-->', () => categoryNav(catalog, null, 'main'))
    .replace('<!--more-cats-->', () => categoryNav(catalog, null, 'more'))
    .replace('<!--listings-->', () => newest.map(tile).join(''))
    .replace('Loading listings…', () => plural(catalog.items.length, 'listing'));
}

// ---------- Category pages ----------

// null when there's no such category or page.
export function renderCategory(catalog, slug, pageNumber) {
  const cat = catalog.bySlug.get(slug);
  if (!cat) return null;
  const total = cat.items.length;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pages) return null;

  const path = pathOf(slug);
  const pageUrl = (n) => (n > 1 ? `${path}?page=${n}` : path);
  const start = (pageNumber - 1) * PER_PAGE;
  const shown = cat.items.slice(start, start + PER_PAGE);
  const graded = cat.items.filter((i) => i.graded).length;
  const prices = cat.items.map(shownPrice).filter(Boolean).sort((a, b) => a.value - b.value);
  const heading = `${cat.name} for sale`;
  const suffix = pageNumber > 1 ? `, page ${pageNumber}` : '';
  const title = `${titleCase(cat.name)} for Sale${suffix} | TerpCards`;
  const facts = !total ? 'None are listed right now. New cards go up often, so check back.' : [
    `${plural(total, 'card')} listed now`,
    slug !== 'graded' && slug !== 'psa-10' && graded ? `${graded} graded` : '',
    prices.length > 1 ? `${money(prices[0])} to ${money(prices[prices.length - 1])}` : '',
  ].filter(Boolean).join(', ') + '.';
  const description = `${cat.about} ${facts}`;
  const crumbs = [['TerpCards', '/'], ['Sports cards for sale', '/cards'], ...(slug ? [[cat.name, path]] : [])];
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'CollectionPage', name: heading, description, url: ORIGIN + pageUrl(pageNumber), isPartOf: { '@id': `${ORIGIN}/#site` } },
      { '@type': 'BreadcrumbList', itemListElement: crumbs.map(([name, p], n) => ({ '@type': 'ListItem', position: n + 1, name, item: ORIGIN + p })) },
    ],
  };
  const pager = pages < 2 ? '' : `<nav class="pager" aria-label="Pages"><p class="pager-count">Showing ${start + 1}–${start + shown.length} of ${total}</p><div class="pager-pages pager-links">` +
    Array.from({ length: pages }, (_, n) => `<a class="page-btn${n + 1 === pageNumber ? ' is-current' : ''}" href="${pageUrl(n + 1)}"${n + 1 === pageNumber ? ' aria-current="page"' : ''} aria-label="Page ${n + 1}">${n + 1}</a>`).join('') + '</div></nav>';
  const fb = catalog.feedback;
  const trust = fb && fb.percent >= 98
    ? `<a class="trust" href="${esc(fb.url)}" target="_blank" rel="noopener"><strong>${fb.percent}% positive eBay feedback</strong>${fb.score ? ` <span class="trust-score">(${fb.score.toLocaleString('en-US')})</span>` : ''}</a>` : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  ${total < INDEX_MIN ? '<meta name="robots" content="noindex, follow">' : `<link rel="canonical" href="${ORIGIN}${pageUrl(pageNumber)}">`}
  <meta name="theme-color" content="#121417">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" sizes="192x192" href="/favicon-192.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${ORIGIN}${pageUrl(pageNumber)}">
  <meta property="og:title" content="${esc(heading)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:image" content="${ORIGIN}/og-image.png">
  <meta name="twitter:card" content="summary_large_image">
  <script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Anton&family=Archivo:wdth,wght@75..100,400..800&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <a class="skip" href="#listings">Skip to listings</a>
  <header class="hero hero-slim">
    <div class="wrap">
      <nav class="topbar" aria-label="Site">
        <a class="topbar-link" href="/">Home</a>
        <a class="topbar-link" href="/cards">All cards</a>
        <a class="topbar-link" href="/sell">Sell me your cards</a>
      </nav>
      <a class="sell-logo cat-logo" href="/" aria-label="TerpCards home"><img src="/img/logo-600.webp" width="600" height="344" alt="TerpCards"></a>
    </div>
  </header>
  <main class="shelf" id="listings" tabindex="-1">
    <div class="wrap">
      <nav class="crumbs" aria-label="Breadcrumb">${crumbs.map(([name, p], n) => (n === crumbs.length - 1 ? `<span aria-current="page">${esc(name)}</span>` : `<a href="${p}">${esc(name)}</a> / `)).join('')}</nav>
      <div class="shelf-title-row"><h1 class="shelf-title">${esc(heading)}</h1>${trust}</div>
      <p class="cat-about">${esc(cat.about)}</p>
      <p class="status">${esc(facts)}${total ? ' Tap a card to buy it on eBay, or make me an offer.' : ''}</p>
      <ul class="grid cat-grid" aria-label="${esc(heading)}">${shown.map(tile).join('')}</ul>
      ${pager}
      <nav class="cats cats-after" aria-label="Card categories">${categoryNav(catalog, slug)}</nav>
    </div>
  </main>
  <footer class="foot">
    <div class="wrap foot-inner">
      <p class="foot-note">TerpCards sells graded and raw sports cards on eBay, runs a live Whatnot show every Wednesday at 5:30&nbsp;PM&nbsp;ET, and sets up at card shows. I also buy collections and singles.</p>
      <nav class="foot-links" aria-label="Footer"><a href="/">Home</a><a href="/cards">All Cards</a><a href="/sell">I Buy Cards</a><a href="/#contact">Contact</a></nav>
    </div>
  </footer>
</body>
</html>`;
}

const titleCase = (t) => t.replace(/(^|[\s-])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/\bAnd\b/g, 'and');

// ---------- Sitemap ----------

export function renderSitemap(catalog) {
  const day = catalog && catalog.updatedAt ? String(catalog.updatedAt).slice(0, 10) : null;
  const url = (path, dated) => `  <url><loc>${ORIGIN}${path}</loc>${dated && day ? `<lastmod>${day}</lastmod>` : ''}</url>`;
  const cats = catalog ? [catalog.bySlug.get(''), ...linked(catalog), ...linked(catalog, 'team'), ...linked(catalog, 'set')] : [];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${
    [url('/', true), url('/sell'), ...cats.map((c) => url(pathOf(c.slug), true))].join('\n')}\n</urlset>\n`;
}
