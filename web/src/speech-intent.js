const clean = (s) => s.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const followUp = /^(?:(?:yes|yeah|okay|ok|and|please|lets|so|sure|um)\s+)*(?:continue|go on|keep going|next|carry on|another one)(?: please)?$/;
export const tourContinuation = (s) => followUp.test(clean(s));
export const shortVisualTurn = (s) => tourContinuation(s) ||
  /^(?:why|how so|why though|focus (?:that|there)|show (?:me|that)|zoom (?:in|out)|go back|what next|that (?:strand|one))$/.test(clean(s));
export const visitorIntent = (s) => /\?|\b(?:what|why|how|where|which|does|can|could|would|tell me|wonder|curious|show|focus|zoom|take me|explain|interested in|help me understand)\b/i.test(s) ||
  /^(?:(?:and|so|oh|well|um|yeah|hey)\W+)*(?:do|are|is|will|should|did|has|have)\b/i.test(s) || shortVisualTurn(s);
export const offeredChoice = (s) => /\b(?:would you (?:rather|like)|do you want|would you prefer)\b/i.test(s) && /\bor\b/i.test(s);
export const biologicalWords = (s) => /\b(?:protein|molecule|fold\w*|ribbons?|strands?|chains?|arrows?|helix|helices|loops?|coils?|sheets?|barrel|residues?|amino acids?|binding|binds?|pocket|sites?|surface|glow\w*|fluorescen\w*|chromophore|enzyme|metal|zinc|calcium|proton|disulfi\w*|hormone|ligand|ion|lobes?|gfp|insulin|calmodulin)\b/i.test(s);
export const offTopic = (s) => /\b(?:weather|football score|time is it|capital of|stock price|your (?:name|voice)|can you hear me)\b/i.test(s) && !biologicalWords(s);
export function visitorThought(s) {
  const words = clean(s);
  if (!words || offTopic(s) ||
      /^(?:(?:hello|hey|hi|yes|yeah|yep|no|nope|okay|ok|right|sure|great|cool|thanks|thank you|thank you so much|got it|i see|mhm|uh|um|so|well|there|please)\s*)+$/.test(words) ||
      /^(?:can you|could you|i want to|i think|what is the|show me the)$/.test(words)) return false;
  // In an active protein conversation even "the twisty bits" is a useful
  // request. The visitor does not have to use a biology term or a question verb.
  return visitorIntent(s) || biologicalWords(s) || words.includes(' ');
}

// Use the speakers' own words to resolve a reference. The model chooses
// positions freely from the sequence and never receives an annotation menu.
export function sequenceQuestion({ latest, history, protein }) {
  const q = latest.text.trim().slice(-600);
  const continuing = tourContinuation(q) || /\b(?:something (?:else|new)|next stop|keep going)\b/i.test(q);
  if (!history.length) return continuing ? 'Which part of ' + protein.commonName + ' should we look at next?' : q;
  const pronoun = /\b(?:that|those|these|them|they|there|this one|one of)\b/i.test(q) ||
    (/\bit\b/i.test(q) && !biologicalWords(q));
  if (!continuing && !shortVisualTurn(q) && !pronoun) return q;
  const lines = history.filter(x => !offeredChoice(x.text) && !offTopic(x.text) &&
    !/\b(?:numbers?|letters?|labels?) (?:just )?(?:tell|tells|mean|means|refer|refers)\b/i.test(x.text));
  const previous = lines.findLast(x => biologicalWords(x.text) || /\b(?:from|residue|position)\s+\d+/i.test(x.text)) ||
    lines.findLast(x => visitorThought(x.text));
  if (!previous) return q;
  const request = continuing ? 'Show a different structural feature of ' + protein.commonName + ' next.' : q;
  const excerpt = previous.text.trim().slice(-210);
  const context = ' Recent discussion: ' + excerpt;
  return request.slice(0, 600 - context.length) + context;
}
