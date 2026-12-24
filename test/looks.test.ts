import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readMarkup, routesOf } from '../scripts/looks/markup.js';
import { lookFor, loadLooks, lookProblems, lookText, screenList } from '../src/delivery/looks.js';
import { classesIn, cssFor, dressMockup } from '../src/delivery/lookPage.js';
import { writeBrd, type Analysis } from '../src/delivery/specs.js';
import { NOTHING_READ } from '../src/delivery/gather.js';
import { drawMockup } from '../src/delivery/uxui.js';
import { allLooks, hasLooksTable, listLooks, saveLook } from '../src/delivery/looksRepo.js';
import { ASKED, brd, design, fakeChat } from './deliveryFakes.js';
import { testDb } from './helpers.js';
import { CSS, DRAWN, look } from './lookFakes.js';

const blank = { today: '', like: '' };
const checked = (over: Record<string, unknown> = {}): Analysis => {
  const a = brd(over) as unknown as Analysis;
  return { ...a, screens: a.screens.map((x) => ({ ...blank, ...x })), requirements: a.requirements.map((r) => ({ ...r, source: 'stated' as const })), memoryChecked: true };
};
describe('which screens a mockup starts from', () => {
  it('lists every screen of every app it knows', () => {
    expect(screenList([look])).toBe('library /books: Books: Find a book\nlibrary /fees: Fees: Fees and reminders');
    expect(screenList([])).toBe('');
  });

  it('takes the screen the BRD named, else the nearest one of the same app as an example', () => {
    const named = lookFor([look], checked({ screens: [{ name: 'Books', purpose: 'Find one', today: 'library /books' }] }));
    expect(named).toMatchObject({ changed: ['/books'], screens: [{ path: '/books' }] });
    const fresh = lookFor([look], checked({ projects: [{ name: 'Library portal', why: 'x' }], screens: [{ name: 'Reminders sent', purpose: 'See the fees reminders' }] }));
    expect(fresh).toMatchObject({ changed: [], screens: [{ path: '/fees' }] });
    const like = lookFor([look], checked({ projects: [], screens: [{ name: 'Fees reminders', purpose: 'x', today: '', like: 'library /books' }] }));
    expect(like).toMatchObject({ changed: [], screens: [{ path: '/books' }] });
  });

  it('knows no look for another app or a new one', () => {
    expect(lookFor([look], checked())).toBeNull();
    expect(lookFor([look], checked({ projects: [{ name: 'librarymaker', why: 'x' }] }))).toBeNull();
    const fence = { new_table: false, new_column: false, new_repository: true, new_project: true, why: '' };
    expect(lookFor([look], checked({ kind: 'new_app', fence, projects: [{ name: 'library', why: 'x' }] }))).toBeNull();
  });

  it('does not take the web look for the mobile app of the same name', () => {
    expect(lookFor([look], checked({ projects: [{ name: 'library mobile app', why: 'x' }] }))).toBeNull();
    expect(lookFor([look], checked({ projects: [{ name: 'Library', why: 'x' }] }))?.look.app).toBe('library');
  });

  it('gives the page first, then the menu, and says what did not fit', () => {
    const got = lookFor([look], checked({ screens: [{ name: 'Books', purpose: 'x', today: 'library /books' }] }));
    if (!got) throw new Error('no look');
    expect(lookText(got)).toMatch(/Books\.tsx[\s\S]*Nav\.tsx[\s\S]*button\.tsx[\s\S]*Card\.tsx/);
    expect(lookText(got, 130)).toMatch(/Left out[^\n]*button\.tsx/);
  });
});

describe('the page in the app’s own look', () => {
  it('keeps only the rules the page uses, and nothing that calls out', () => {
    const css = cssFor(CSS, new Set(['p-4', '2xl:p-4', 'data-[state=active]:shadow', 'animate-spin', 'tile']));
    expect(css).toMatch(/--primary:228[\s\S]*body\{color:navy\}[\s\S]*\.p-4\{padding:1rem\}/);
    expect(css).toContain('.\\32xl\\:p-4');
    expect(css).toContain('[data-state=active]');
    expect(css).toContain('@keyframes spin');
    expect(css).not.toMatch(/unused|md\\:flex|\.dark|never|font-face|https:/);
  });

  it('puts in the real stylesheet and icons, and drops the agent’s own styles and scripts', () => {
    const page = dressMockup(DRAWN, look);
    expect(page).toMatch(/\.p-4\{padding:1rem\}/);
    expect(page).not.toMatch(/99px|alert\(1\)|onclick|data-icon/);
    expect(page).toMatch(/<svg[^>]*class="w-4 h-4"[^>]*>\s*<path d="M1 1h2">/);
    expect(page).toMatch(/data-state="active"/);
    expect(page).toMatch(/\.fd-screen\{/);
    expect(dressMockup('sorry', look)).toBe('');
  });

  it('knows a class again after the page was made safe', () => {
    const page = dressMockup(DRAWN.replace('class="p-4 ', 'class="[&_svg]:w-4 open p-4 '), look);
    expect(page).toContain('[&amp;_svg]:w-4');
    expect(page).toMatch(/\\\[\\&_svg\\\]\\:w-4 svg\{width:1rem\}/);
    expect(page).toContain('.open:not(.shut){top:0}');
  });

  it('is not slowed down or restyled by an odd answer', () => {
    const page = dressMockup(DRAWN.replace('</head>', '<style>.p-4{padding:98px}</style ></head>'), look);
    expect(page).not.toMatch(/98px/);
    const began = Date.now();
    dressMockup(`<!DOCTYPE html><html><body>${'<i data-icon= '.repeat(9_000)}</body></html>`, look);
    dressMockup(`<!DOCTYPE html><html><body><p style="${'url('.repeat(15_000)}">x</p></body></html>`, look);
    expect(Date.now() - began).toBeLessThan(2_000);
  });

  it('refuses a page that made up its own look', () => {
    expect(lookProblems(dressMockup(DRAWN, look), look)).toEqual([]);
    const own = DRAWN.replace(/class="p-4[^"]*"/, 'class="my-card nice-box blue-thing a1 a2 a3 a4 a5 a6 a7 a8 a9"').replace('fd-screen', 'screen');
    expect(lookProblems(dressMockup(own, look), look).join(' ')).toMatch(/fd-screen[\s\S]*my-card/);
    expect(classesIn('<p class="a b"><b class=\'c\'>')).toEqual(new Set(['a', 'b', 'c']));
  });
});

describe('the mockup starts from the real screen', () => {
  it('is shown the screens while writing the BRD, and may only name one of them', async () => {
    const chat = fakeChat({ brd: (_p, n) => brd({ screens: [{ name: 'Fees', purpose: 'x', today: n === 1 ? 'library /nowhere' : 'library /fees', like: n === 1 ? 'library /neither' : '' }] }) });
    const got = await writeBrd(chat, { title: 'Fees', source: ASKED, research: null, answers: '', got: NOTHING_READ, screens: screenList([look]), feedback: '', previous: '', mayAsk: true });
    expect(chat.prompts[0]?.prompt).toMatch(/<screens>[\s\S]*library \/fees/);
    expect(chat.prompts[1]?.prompt).toMatch(/APP ERROR[\s\S]*library \/nowhere[\s\S]*library \/neither/);
    expect(got.value.screens[0]?.today).toBe('library /fees');
  });

  it('cuts whole files, not the prompt, when the BRD is long', async () => {
    const long = { ...look, files: { ...look.files, 'src/Fees.tsx': 'f'.repeat(20_000), 'src/Nav.tsx': 'n'.repeat(50_000) } };
    const requirements = Array.from({ length: 20 }, (_, i) => ({ id: `R${i + 1}`, text: 'x'.repeat(490), quote: '', priority: 'must', acceptance: Array.from({ length: 5 }, () => 'y'.repeat(490)) }));
    const a = checked({ requirements, screens: [{ name: 'Fees', purpose: 'x', today: 'library /fees' }] });
    const chat = fakeChat({ mockup: DRAWN });
    await drawMockup(chat, { analysis: a, title: 'Fees', design, feedback: '', chosen: lookFor([long], a) });
    expect(chat.prompts[0]?.prompt).toMatch(/Left out, too long: src\/Nav\.tsx\n=== END DATA \w+ ===$/);
  });

  it('gets the markup of that screen and answers in its look', async () => {
    const chat = fakeChat({ mockup: DRAWN });
    const a = checked({ screens: [{ name: 'Fees', purpose: 'x', today: 'library /fees' }] });
    const got = await drawMockup(chat, { analysis: a, title: 'Fees', design, feedback: '', chosen: lookFor([look], a) });
    expect(chat.prompts[0]?.prompt).toMatch(/Fees and reminders/);
    expect(chat.prompts[0]?.prompt).not.toMatch(/Find a book/);
    expect(got.value).toMatch(/--primary:228/);
    const plain = await drawMockup(fakeChat(), { analysis: a, title: 'Fees', design, feedback: '', chosen: null });
    expect(plain.value).not.toMatch(/--primary/);
  });
});

describe('taking a look from an app’s code', () => {
  const page = `import { Star } from 'lucide-react';
import Card from './Card';
const TOKEN = 'do-not-copy';
const tabs = [{ to: '/fees', label: 'Fees' }];
const demo = [{ label: 'Try it', email: 'demo@library.example', password: 'let-me-in' }];
export default function Fees({ big = false }) {
  const [rows, setRows] = useState([]);
  useEffect(() => { fetch('/secret-endpoint'); }, []);
  if (rows.loading) return <p className="p-4">Loading</p>;
  // a private remark
  return (<main className="grid" onClick={() => save(TOKEN)}>{/* another remark */}<h1>Fees and reminders</h1><p title="boss@library.example">Ask us</p><Star className="w-4" />{rows.map((r) => <Card key={r.id} row={r} onPay={() => pay(r)} />)}</main>);
}`;

  it('keeps markup and labels, and leaves out logic, remarks and handlers', () => {
    const m = readMarkup(page, 'src/Fees.tsx');
    expect(m.text).toMatch(/component Fees[\s\S]*<main className="grid">[\s\S]*<h1>Fees and reminders<\/h1>/);
    expect(m.text).toMatch(/label: 'Fees'/);
    expect(m.text).not.toMatch(/do-not-copy|let-me-in|demo@|boss@|secret-endpoint|remark|onClick|onPay|useState|key=/);
    expect(m.uses).toMatchObject({ Card: 1, Star: 1 });
    expect(m.imports).toMatchObject({ Card: './Card', Star: 'lucide-react' });
    expect(m.heading).toBe('Fees and reminders');
  });

  it('leaves out what looks like a sign-in, wherever it is written', () => {
    const m = readMarkup(`export function Login({ pass = 'Winter2026!', size = 'small', cls = 'px-4' }) {
      if (user === 'root#1') return <b>Hi</b>;
      return <p title={'token=abc123'} className={size === 'small' ? 'p-4' : ''}>Demo password: hunter22 <input type="password" id="password" /></p>;
    }`, 'Login.tsx');
    expect(m.text).not.toMatch(/Winter2026|root#1|abc123|hunter22/);
    expect(m.text).toMatch(/size='small', cls='px-4'[\s\S]*Demo password: …[\s\S]*type="password"/);
  });

  it('finds the page behind each route, inside its guards', () => {
    expect(routesOf('const x = <Routes><Route path="/fees" element={<Guard><Fees /></Guard>} /><Route path="*" element={<NotFound />} /></Routes>')).toEqual([{ path: '/fees', component: 'Fees' }]);
  });
});

describe('the looks on disk', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'looks-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('reads good files, skips broken ones with a word about it, and is fine with none', async () => {
    const said: string[] = [];
    await writeFile(join(dir, 'library.json'), JSON.stringify(look));
    await writeFile(join(dir, 'broken.json'), '{"app": 1}');
    await mkdir(join(dir, 'folder.json'));
    expect((await loadLooks(dir, (m) => said.push(m))).map((l) => l.app)).toEqual(['library']);
    expect(said).toHaveLength(2);
    expect(await loadLooks(join(dir, 'missing'), (m) => said.push(m))).toEqual([]);
    expect(said).toHaveLength(2);
  });
});

describe('the looks in the database', () => {
  it('keeps one per application, lets the folder go first, and is no reason to stop when something is wrong', async () => {
    const db = await testDb();
    const dir = await mkdtemp(join(tmpdir(), 'looks-'));
    const said: string[] = [];
    const warn = (m: string): void => void said.push(m);
    try {
      expect(await hasLooksTable(db)).toBe(true);
      expect(await allLooks(db, undefined, warn)).toEqual([]);
      expect(await saveLook(db, look)).toBeNull();
      expect(await listLooks(db, warn)).toEqual([look]);
      expect(await saveLook(db, { ...look, commit: 'def5678' })).toBe('abc1234');
      await saveLook(db, { ...look, app: 'shop' });
      await db.query("INSERT INTO app_looks (app, commit, taken_at, body) VALUES ('broken', 'x', now(), '{}')");
      await writeFile(join(dir, 'library.json'), JSON.stringify({ ...look, commit: 'newer' }));
      expect((await allLooks(db, dir, warn)).map((l) => [l.app, l.commit])).toEqual([['library', 'newer'], ['shop', 'abc1234']]);
      expect(said.join()).toMatch(/look of broken in the database/);
      await db.query('DROP TABLE app_looks');
      expect(await hasLooksTable(db)).toBe(false);
      expect((await allLooks(db, dir, warn)).map((l) => l.app)).toEqual(['library']);
      expect(said.at(-1)).toMatch(/could not be read/);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await db.close();
    }
  });
});
