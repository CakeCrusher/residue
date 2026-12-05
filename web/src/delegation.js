// Live can request help well before a cold sequence model returns its offset.
export function belongsToDelegation(original, utterance) {
  const canonical = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const first = canonical(original),
    second = canonical(utterance);
  if (!first || !second) return false;
  const [small, large] = first.length < second.length ? [first, second] : [second, first];
  return small.split(' ').length >= 3 && (' ' + large + ' ').includes(' ' + small + ' ');
}

export function selectedEvidenceReply(question, result, estimate) {
  if (
    !result ||
    !/\b(?:this|these|that|highlight(?:ed)?|selection|prediction|estimate|current)\b/i.test(
      question,
    ) ||
    !/\b(?:overlap|cover|entire|whole|partial|part of|complete|evidence|how many|what is known|what do we know|match)\b/i.test(
      question,
    )
  )
    return null;
  const hit = result.evidence?.[0];
  if (!hit || !result.selected_residues) return result.summary;
  const selected = result.selected_residues;
  const exact = hit.overlap === selected && hit.overlap === hit.annotated_residues;
  return `${hit.overlap} of the ${selected} ${estimate ? 'predicted' : 'selected'} residues overlap the documented feature “${hit.label}”. Its full annotation covers ${hit.annotated_residues} residues. ${exact ? 'The two sets cover the same residues.' : 'The two sets overlap partially.'} ${result.coverage}`;
}

// The server issues Live delegation IDs. An unfamiliar offset can arrive before
// or after its ID, so defer briefly and correlate the evidence either way.
export function offsetResearch({ protein, lookup, publish, onEvidence, delay = 650 }) {
  const cache = new Map(),
    pending = new Map();
  let shown = null,
    sequence = 0,
    timer,
    closed = false;
  const keyOf = (f) => protein.id + '@' + f.spans.map((s) => s.start + '-' + s.end).join(',');
  function clear() {
    clearTimeout(timer);
    timer = undefined;
  }
  function emit(entry, result, delegationId) {
    if (closed || entry !== shown) return;
    onEvidence?.(entry.feature, result);
    const coloredEvidence = [];
    for (const hit of result.evidence || []) {
      for (const row of entry.feature.highlights || []) {
        const shared = (hit.spans || []).map(s => [Math.max(row.start, s.start), Math.min(row.end, s.end)])
          .filter(([start, end]) => start <= end)
          .map(([start, end]) => start === end ? start : start + '–' + end);
        if (shared.length) coloredEvidence.push(row.cue + ' overlaps ' + hit.label + ' at ' + shared.join(', '));
      }
    }
    publish('session.thinking.append', {
      content:
        'Evidence for the currently displayed residues. ' +
        result.summary +
        (coloredEvidence.length ? ' Documented overlaps by color: ' + coloredEvidence.join('. ') + '.' : '') +
        (entry.feature.estimate && result.evidence?.length && result.selected_residues
          ? ' Of the ' +
            result.selected_residues +
            ' predicted residues, ' +
            result.evidence[0].overlap +
            ' overlap the first documented feature. Different positions indicate a partial match.'
          : '') +
        ' Sources: ' +
        result.sources.map((s) => s.label + ' ' + s.url).join(' | ') +
        '.',
      delegation_id: delegationId || null,
    });
  }
  function run(entry, id) {
    if (closed || !entry || entry !== shown) return;
    clear();
    if (id) entry.id = id;
    const memo = cache.get(entry.key);
    if (memo) {
      emit(entry, memo, entry.id);
      entry.resolved = true;
      return;
    }
    if (entry.waiting) return;
    entry.waiting = true;
    let job = pending.get(entry.key);
    if (!job) {
      job = lookup(protein.id, entry.feature.spans)
        .then((r) => {
          cache.set(entry.key, r);
          return r;
        })
        .finally(() => pending.delete(entry.key));
      pending.set(entry.key, job);
    }
    job
      .then(
        (r) => {
          entry.resolved = true;
          emit(entry, r, entry.id);
        },
        () => {
          if (!closed && shown === entry)
            publish('session.thinking.append', {
              content:
                'The source lookup is unavailable. Distinguish the selected coordinates from an unknown function. The visitor can open the UniProt reference.',
              delegation_id: entry.id || null,
            });
        },
      )
      .finally(() => {
        entry.waiting = false;
      });
  }
  return {
    show(feature, id, eager = true) {
      clear();
      shown = {
        feature,
        key: keyOf(feature),
        sequence: ++sequence,
        id: id || null,
        waiting: false,
        resolved: false,
      };
      if (!feature.needsResearch || !eager) return;
      const target = shown;
      if (id || cache.has(shown.key)) run(shown, id);
      else timer = setTimeout(() => run(target, null), delay);
    },
    delegated(id, explicit = false) {
      if (!shown) return false;
      if (shown.resolved && !explicit) {
        publish('session.thinking.append', {
          content:
            'The checked evidence for the displayed residues is already in this conversation. Continue with that context.',
          delegation_id: id,
        });
        return true;
      }
      if (!shown.feature.needsResearch && !explicit) return false;
      run(shown, id);
      return true;
    },
    clearView() {
      shown = null;
      clear();
    },
    stop() {
      closed = true;
      shown = null;
      clear();
    },
  };
}
