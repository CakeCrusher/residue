import { belongsToDelegation, offsetResearch } from './delegation.js';
import { streamingDictation } from './dictation.js';
import { requestedRanges } from './spoken-range.js';
import { visitorIntent } from './speech-intent.js';
import { briefings } from './briefings.js';
import { assignHighlights, highlightContext, mentionedHighlights } from './highlights.js';
const microphone = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  video: false,
};
export const recognitionType = () => window.SpeechRecognition || window.webkitSpeechRecognition;
export function viewerUpdate(protein, feature, role, movement = {}, note = '') {
  const state = {
    protein: protein.commonName, feature: feature.label, residues: feature.spans,
    highlights: highlightContext(protein, feature.highlights || assignHighlights(feature.spans)),
    view: feature.sequenceOnly ? 'Sequence selection outside the measured structure'
      : movement.keepCamera ? 'Highlight updated in the current framing' : 'Camera focused on the highlighted residues',
    source: feature.estimate ? 'Fine-tuned Clairic Flash' : feature.measurement ? 'Measured structure' : 'Viewer selection',
    tentative: Boolean(feature.tentative), explanation: feature.description, reference: feature.sourceUrl,
    ...(movement.recent?.length ? {recentlyViewed: movement.recent.slice(-4)} : {}),
    ...(Number.isFinite(movement.observed) ? { residuesWithCoordinates: movement.observed } : {}),
    origin: {visitor:'Earlier visitor speech', guide:'Earlier guide explanation', context:'Already selected when connected'}[role] || 'Viewer',
    ...(note ? { evidenceNote:note } : {}),
  };
  return 'Read-only screen state. This records a completed change. Keep listening.\n' + JSON.stringify(state);
}
const messageFor = (code) =>
  ({
    'not-allowed':
      'Microphone access is off. Allow microphone access in your browser, then reconnect.',
    'audio-capture': 'No microphone is available. Connect a microphone and try again.',
    network: 'Browser dictation could not connect. Switch to the voice guide or reconnect.',
    'language-not-supported':
      'This browser cannot transcribe English. Connect a microphone and try again.',
  })[code] ?? 'Dictation stopped. Press the microphone to start again.';

let useStreaming = false;
export function transcription(options) {
  const { onLine, onState, onError } = options;
  const Recognition = recognitionType();
  if (!Recognition || useStreaming) return streamingDictation(options);
  const recognizer = new Recognition();
  recognizer.lang = 'en-US';
  recognizer.interimResults = true;
  recognizer.continuous = true;
  let stopped = false,
    automatic = false,
    fallback,
    session = 0,
    restart;
  function closeNative() {
    clearTimeout(restart);
    try {
      recognizer.abort();
    } catch {}
  }
  function stop() {
    stopped = true;
    closeNative();
    fallback?.stop();
  }
  recognizer.onstart = () => {
    session++;
    if (!stopped && !automatic) onState('listening');
  };
  recognizer.onresult = (e) => {
    if (stopped || automatic) return;
    for (let i = e.resultIndex; i < e.results.length; i++)
      onLine('visitor', e.results[i][0].transcript, {
        key: `dictation-${session}-${i}`,
        final: e.results[i].isFinal,
      });
  };
  recognizer.onerror = (e) => {
    if (stopped || automatic || e.error === 'no-speech') return;
    if (['network', 'service-not-allowed', 'language-not-supported'].includes(e.error)) {
      automatic = true;
      useStreaming = true;
      closeNative();
      onState('connecting');
      try {
        fallback = streamingDictation(options);
      } catch (error) {
        stop();
        onError(error.message);
      }
      return;
    }
    stop();
    onError(messageFor(e.error));
  };
  recognizer.onend = () => {
    if (!stopped && !automatic)
      restart = setTimeout(() => {
        try {
          recognizer.start();
        } catch {
          stop();
          onError('Browser dictation stopped. Tap the microphone to reconnect.');
        }
      }, 280);
  };
  recognizer.start();
  return { stop, show() {} };
}

function untilIce(peer) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timeout);
      peer.removeEventListener('icegatheringstatechange', change);
      resolve();
    };
    const change = () => {
      if (peer.iceGatheringState === 'complete') done();
    };
    const timeout = setTimeout(done, 2500);
    peer.addEventListener('icegatheringstatechange', change);
  });
}

export function liveVoice({
  protein,
  model = 'auto',
  onLine,
  onState,
  onError,
  onStop,
  onEvidence,
  getStream = () => navigator.mediaDevices.getUserMedia(microphone),
}) {
  let peer,
    channel,
    stream,
    audio,
    stopped = false,
    ready = false,
    shutdown,
    watchdog,
    idle,
    maximum,
    delegation;
  const cancel = new AbortController();
  const seenDelegations = new Set();
  const send = (type, ext = {}) => {
    if (ready && channel?.readyState === 'open')
      channel.send(JSON.stringify({ type, event_id: crypto.randomUUID(), ...ext }));
  };
  let lastVisitor = '',
    visitorAt = 0,
    delegationAt = 0,
    delegatedWords = '',
    lastFeatureQuestion = '',
    lastFeature;
  const research = offsetResearch({
    protein,
    onEvidence,
    publish: send,
    lookup: async (protein_id, spans) => {
      const r = await fetch('/api/research', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protein_id, spans }),
        signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(6500)]),
      });
      if (!r.ok) throw new Error('Source lookup unavailable');
      return r.json();
    },
  });
  function clean() {
    clearTimeout(shutdown);
    clearTimeout(watchdog);
    clearTimeout(idle);
    clearTimeout(maximum);
    if (peer) {
      peer.onconnectionstatechange = null;
      peer.ontrack = null;
    }
    if (channel) {
      channel.onclose = null;
      channel.onmessage = null;
    }
    stream?.getTracks().forEach((t) => t.stop());
    if (audio) {
      audio.pause();
      audio.srcObject = null;
    }
    channel?.close();
    peer?.close();
    ready = false;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    research.stop();
    cancel.abort();
    stream?.getTracks().forEach((t) => t.stop());
    if (ready && channel?.readyState === 'open') {
      send('session.close');
      shutdown = setTimeout(clean, 1000);
    } else clean();
  }
  function error(msg) {
    if (!stopped) {
      stop();
      onError(msg);
    }
  }
  function quietTimer() {
    clearTimeout(idle);
    idle = setTimeout(() => {
      stop();
      onStop('Voice paused after a quiet minute.');
    }, 65000);
  }
  function event(e) {
    if (e.type === 'session.closed') {
      const unexpected = !stopped;
      stopped = true;
      clean();
      if (unexpected) onStop('Live voice ended.');
      return;
    }
    if (stopped) return;
    if (e.type === 'session.started' && !ready) {
      ready = true;
      clearTimeout(watchdog);
      send('session.commentary.append', {
        content: 'The microphone is connected. Open the conversation once by saying this short introduction aloud, then leave room for the visitor: ' + briefings[protein.id].opening,
        delegation_id: null,
      });
      onState('listening');
      quietTimer();
      maximum = setTimeout(() => {
        stop();
        onStop('This voice session has ended. Start another whenever you like.');
      }, 6 * 60000);
    }
    const role =
      e.type === 'session.input_transcript.delta'
        ? 'visitor'
        : e.type === 'session.output_transcript.delta'
          ? 'guide'
          : null;
    if (role && typeof e.delta === 'string') {
      if (role === 'visitor') {
        const now = Date.now();
        lastVisitor = ((now - visitorAt < 3600 ? lastVisitor : '') + e.delta).slice(-600);
        visitorAt = now;
      }
      quietTimer();
      onLine(role, e.delta, {
        append: true,
        start: e.start_ms,
        end: e.end_ms,
        eventId: e.event_id,
        captionOnly: role === 'guide' && !visitorAt,
      });
    }
    if (
      e.type === 'session.delegation.created' &&
      e.delegation?.id &&
      !seenDelegations.has(e.delegation.id)
    ) {
      delegation = e.delegation.id;
      delegationAt = Date.now();
      delegatedWords = lastVisitor;
      seenDelegations.add(delegation);
      const recent = Date.now() - visitorAt < 12000 ? lastVisitor : '';
      const explicit =
        /\b(?:look (?:it |that |this )?up|check (?:a|the|its) (?:sources?|evidence|database|records?)|research|verify|what.*evidence)\b/i.test(
          recent,
        );
      const requested = requestedRanges(recent, protein.sequence);
      const anotherRange =
        requested?.spans && JSON.stringify(requested.spans) !== JSON.stringify(lastFeature?.spans);
      const newSiteQuestion = Boolean(lastFeature && recent && !explicit &&
        !mentionedHighlights(recent, lastFeature.highlights || assignHighlights(lastFeature.spans)).length &&
        !/\b(?:this|these|the current|the highlighted) (?:selection|highlight|offset|residues|site)\b/i.test(recent) &&
        visitorIntent(recent) &&
        !belongsToDelegation(recent, lastFeatureQuestion));
      if (anotherRange || newSiteQuestion || !research.delegated(delegation, explicit))
        send('session.thinking.append', {
          content: anotherRange || newSiteQuestion
            ? 'The viewer is resolving the newly requested coordinates. Wait for the exact selection and its evidence.'
            : lastFeature
              ? 'Current view: ' + lastFeature.label + '. ' + lastFeature.description
              : 'The client is following the spoken question. Use the supplied protein briefing for general teaching.',
          delegation_id: delegation,
        });
    }
    if (e.type === 'error' && e.error?.code === 'session_expired')
      error('This voice session expired. You can start another.');
  }
  async function start() {
    try {
      if (!navigator.mediaDevices || !window.RTCPeerConnection)
        throw new Error(
          'Live voice needs a browser with microphone and WebRTC support. Connect a microphone and try again.',
        );
      stream = await getStream();
      if (stopped) {
        clean();
        return;
      }
      peer = new RTCPeerConnection();
      audio = new Audio();
      audio.autoplay = true;
      peer.ontrack = (e) => {
        audio.srcObject = e.streams[0] || new MediaStream([e.track]);
        audio.play().catch(() => {});
      };
      stream.getAudioTracks().forEach((track) => peer.addTrack(track, stream));
      channel = peer.createDataChannel('oai-events');
      channel.onmessage = ({ data }) => {
        try {
          event(JSON.parse(data));
        } catch {}
      };
      channel.onclose = () => {
        if (!stopped) error('The voice connection closed. You can reconnect.');
      };
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === 'failed')
          error('The voice connection dropped. You can reconnect.');
      };
      await peer.setLocalDescription(await peer.createOffer());
      await untilIce(peer);
      if (stopped) return;
      const r = await fetch('/api/live', {
        method: 'POST',
        signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(24000)]),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protein_id: protein.id, model, sdp: peer.localDescription.sdp }),
      });
      const result = await r.json();
      if (!r.ok) throw new Error(result.error || 'The voice service could not connect.');
      if (stopped) return;
      watchdog = setTimeout(
        () => error('Live voice did not finish connecting. Try again or use Transcribe.'),
        15000,
      );
      await peer.setRemoteDescription({ type: 'answer', sdp: result.sdp });
    } catch (e) {
      if (!stopped)
        error(
          e.name === 'NotAllowedError'
            ? messageFor('not-allowed')
            : e.message || 'Microphone unavailable. Connect a microphone and try again.',
        );
    }
  }
  start();
  return {
    stop,
    clearView() {
      research.clearView();
      lastFeature = null;
      lastFeatureQuestion = '';
      if (ready && !stopped)
        send('session.thinking.append', {
          content:
            'The viewer is back at the whole protein. No individual residues are currently highlighted.',
          delegation_id: delegation ?? null,
        });
      delegation = null;
      delegatedWords = '';
    },
    inform(content) {
      if (ready && !stopped && content)
        send('session.thinking.append', {
          content: 'Viewer evidence: ' + content,
          delegation_id: delegation ?? null,
        });
    },
    show(feature, role, visited = [], note = '', utterance = '', movement = {}) {
      if (!ready || stopped || !feature) return;
      const age = Date.now() - delegationAt;
      const sameRequest = role === 'visitor' && belongsToDelegation(delegatedWords, utterance);
      const id =
        role !== 'context' && (age < 9000 || (age < 90000 && sameRequest)) ? delegation : null;
      lastFeature = feature;
      lastFeatureQuestion = role === 'visitor' ? utterance : '';
      send('session.thinking.append', {
        content: viewerUpdate(protein, feature, role, {...movement, recent: visited}, note), delegation_id: id,
      });
      research.show(feature, id, role !== 'context');
      delegation = null;
      delegatedWords = '';
    },
  };
}
