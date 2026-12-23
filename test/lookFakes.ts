import type { Look } from '../src/delivery/looks.js';

/** A made-up library app: no real application's screens belong in this repository. */
export const CSS = [
  ':root{--primary:228 68% 28%}body{color:navy}.dark{--primary:1 1% 1%}',
  '.p-4{padding:1rem}.bg-primary{background:hsl(var(--primary))}.hover\\:underline:hover{text-decoration:underline}.unused{color:red}',
  '@media (min-width:1536px){.\\32xl\\:p-4{padding:1rem}.md\\:flex{display:flex}}',
  '.data-\\[state\\=active\\]\\:shadow[data-state=active]{box-shadow:0 0 1px}.dark .p-4{padding:0}',
  '@keyframes spin{to{transform:rotate(360deg)}}@keyframes never{to{top:0}}.animate-spin{animation:spin 1s}',
  '@font-face{font-family:x;src:url(https://e/x.woff)}.tile{background:url(https://e/x.png)}',
  '.\\[\\&_svg\\]\\:w-4 svg{width:1rem}.open:not(.shut){top:0}.rounded{border-radius:4px}.border{border-width:1px}.flex{display:flex}.grid{display:grid}.gap-2{gap:.5rem}.text-sm{font-size:14px}.font-bold{font-weight:700}.w-4{width:1rem}.h-4{height:1rem}.shadow{box-shadow:none}',
].join('');
export const look: Look = {
  app: 'library', names: ['library', 'library portal'], commit: 'abc1234', takenAt: '2026-12-23T00:00:00.000Z', css: CSS,
  icons: { Star: '<path d="M1 1h2"></path>' },
  files: { 'src/Nav.tsx': 'component Nav\n<nav class="flex">Library</nav>', 'src/ui/button.tsx': 'const buttonVariants = cva("rounded")', 'src/Books.tsx': 'component Books\n<h1>Find a book</h1>', 'src/Fees.tsx': 'component Fees\n<h1>Fees and reminders</h1>', 'src/Card.tsx': 'component Card\n<div>card</div>' },
  screens: [{ path: '/books', name: 'Books: Find a book', files: ['src/Books.tsx', 'src/Nav.tsx', 'src/ui/button.tsx', 'src/Card.tsx'] }, { path: '/fees', name: 'Fees: Fees and reminders', files: ['src/Fees.tsx', 'src/Nav.tsx'] }],
};

/** What an agent sends back: the app's classes, and a few things that must not get through. */
export const DRAWN = `<!DOCTYPE html><html><head><title>x</title><style>.p-4{padding:99px}</style></head><body>
<section class="fd-screen"><h2 class="fd-name">Fees</h2><div class="p-4 bg-primary rounded border flex grid gap-2 text-sm font-bold md:flex"><i data-icon="Star" class="w-4 h-4"></i><i data-icon="Nope"></i>Fees</div>
<button data-state="active" class="data-[state=active]:shadow hover:underline fd-new" onclick="x()">Pay</button><script>alert(1)</script></section>${'<p>Row</p>'.repeat(20)}</body></html>`;
