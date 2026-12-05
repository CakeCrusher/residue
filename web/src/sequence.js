import { assignHighlights } from './highlights.js';
const $ = (id) => document.getElementById(id);
const element = (tag, cls, text) => {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
};
const contains = (spans, n) => spans.some((s) => s.start <= n && n <= s.end);
const coordinates = (s) => (s.start === s.end ? `${s.start}` : `${s.start}–${s.end}`);

export function showSequence(protein, feature, startingAt) {
  const dialog = $('sequence-dialog');
  $('sequence-accession').textContent = `Canonical sequence · ${protein.id}`;
  $('sequence-title').textContent = protein.name;
  $('sequence-summary').textContent = feature
    ? `${feature.label} · ${feature.spans.length > 4 ? feature.spans.length + ' selected intervals' : feature.spans.map(coordinates).join(', ')}`
    : `${protein.sequence.length} amino acids`;
  const count = matchMedia('(max-width: 530px)').matches ? 20 : 40;
  const rows = document.createDocumentFragment();
  const highlights = feature?.highlights || assignHighlights(feature?.spans || []);
  for (let start = 0; start < protein.sequence.length; start += count) {
    const row = element('div', 'sequence-row', '');
    row.append(element('span', 'sequence-index', String(start + 1)));
    const letters = element('div', 'letters', '');
    for (let index = start; index < Math.min(start + count, protein.sequence.length); index++) {
      const n = index + 1;
      const chosen = highlights.find(s => s.start <= n && n <= s.end);
      const letter = element(
        chosen ? 'mark' : 'span',
        contains(protein.observedSpans, n) ? '' : 'unresolved',
        protein.sequence[index],
      );
      if (chosen) {
        row.dataset.selected = 'true';
        letter.dataset.position = String(n);
        letter.style.setProperty('--range-color', chosen.hex);
        letter.title = chosen.color + ' · ' + n;
      }
      if ((index - start) % 10 === 0 && index > start)
        letters.append(element('span', 'sequence-gap', ' '));
      letters.append(letter);
    }
    row.append(
      letters,
      element(
        'span',
        'sequence-index last',
        String(Math.min(start + count, protein.sequence.length)),
      ),
    );
    rows.append(row);
  }
  $('sequence-rows').replaceChildren(rows);
  const legend = $('sequence-legend');
  legend.replaceChildren();
  if (feature) legend.append(element('span', '', highlights.length === 1 ? 'Colored letters mark the selection' : 'Letter colors match the 3D view'));
  if (protein.observedSpans.reduce((n, s) => n + s.end - s.start + 1, 0) < protein.sequence.length)
    legend.append(element('span', 'legend-missing', `Without coordinates in ${protein.pdb}`));
  $('sequence-reference').href = `https://www.uniprot.org/uniprotkb/${protein.id}/entry#sequences`;
  if (!dialog.open) dialog.showModal();
  const selector = $('sequence-interval');
  const spans = highlights;
  $('interval-picker').hidden = spans.length < 2;
  selector.replaceChildren(
    ...spans.map(
      (span, i) =>
        new Option(span.color + ' · ' + coordinates(span) + ' · ' + (i + 1) + ' of ' + spans.length, String(i)),
    ),
  );
  const go = (initial = false) => {
    const selected = spans[Number(selector.value)];
    const marks = [...$('sequence-rows').querySelectorAll('mark')];
    for (const mark of marks) {
      const n = Number(mark.dataset.position);
      mark.classList.toggle(
        'current-interval',
        Boolean(selected && n >= selected.start && n <= selected.end),
      );
    }
    const first = $('sequence-rows').querySelector('mark.current-interval');
    if (first)
      first.scrollIntoView({
        block: 'nearest',
        behavior:
          initial || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    else dialog.querySelector('.sequence-scroll').scrollTop = 0;
  };
  selector.value = String(
    Math.max(
      0,
      spans.findIndex((s) => s.start === startingAt),
    ),
  );
  selector.onchange = () => go();
  go(true);
}
$('close-sequence').addEventListener('click', () => $('sequence-dialog').close());
$('sequence-dialog').addEventListener('click', (e) => {
  if (e.target !== $('sequence-dialog')) return;
  const b = e.target.getBoundingClientRect();
  if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)
    e.target.close();
});
