/* Run from an isolated browser tab displaying the actual explorer. The test supplies
   generated speech without opening the computer microphone or using its speakers. */
window.mountResidueVoiceTest = async function mountResidueVoiceTest({ clips, protein, mode, firstClip, keepSelection = false }) {
  const $ = id => document.getElementById(id);
  const q = { events:[], routing:[], changes:[], transcriptions:[], research:[], capture:[], maps:[], packetCounts:{ sent:0, received:0, inboundEnergy:0 }, errors:[] };
  // Keep generated QA speech out of the operator’s saved session history. The guard
  // lasts until this dedicated test tab reloads, including its app pagehide handler.
  if (!window.residueQaStorageGuard) {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (this === localStorage && (key === 'residue.voice-sessions.v1' || key.startsWith('residue.voice-session.v2.'))) return;
      return save.call(this, key, value);
    };
    window.residueQaStorageGuard = true;
  }
  const time = () => Math.round(performance.now());
  const record = (kind, extra = {}) => q.events.push({ kind, ms:time(), ...extra });
  const decoder = new OfflineAudioContext(1,1,24000);
  const buffers = {};
  for (const [id, source] of Object.entries(clips)) {
    const bytes = source.startsWith('http') ? await (await fetch(source)).arrayBuffer() : Uint8Array.from(atob(source), c => c.charCodeAt(0)).buffer;
    buffers[id] = await decoder.decodeAudioData(bytes);
  }
  let clip, started, nextAudio, active = true;
  q.play = id => {if(!active)return;clip=buffers[id];started=performance.now();record('fixture',{id});};
  const tracks = [];
  function generatedStream() {
    const generator = new MediaStreamTrackGenerator({kind:'audio'}), writer=generator.writable.getWriter();
    tracks.push(generator); const rate=24000,size=480;let tick=0,busy=false;
    const interval=setInterval(async()=>{
      if(generator.readyState==='ended'||!active) {clearInterval(interval);return;}
      if(busy)return;busy=true;const values=new Float32Array(size);
      if(clip){const cursor=Math.floor((performance.now()-started)*clip.sampleRate/1000),data=clip.getChannelData(0);for(let i=0;i<size;i++)values[i]=data[cursor+Math.floor(i*clip.sampleRate/rate)]||0;}
      const frame=new AudioData({format:'f32-planar',sampleRate:rate,numberOfFrames:size,numberOfChannels:1,timestamp:tick++*20000,data:values});
      try{await writer.write(frame);}catch{clearInterval(interval);}finally{frame.close();busy=false;}
    },20);
    return new MediaStream([generator]);
  }
  const originalGet=navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia=async()=>{q.capture.push({ms:time(),type:'app audio capture'});if(mode==='transcribe'){clearTimeout(nextAudio);nextAudio=setTimeout(()=>q.play(firstClip),1000);}return generatedStream();};
  const R=window.SpeechRecognition||window.webkitSpeechRecognition;
  const originalRecognition=R?.prototype.start;
  if(R && mode==='transcribe')R.prototype.start=function(){
    const mock=generatedStream(); q.capture.push({ms:time(),type:'native recognizer'});
    this.addEventListener('start',()=>{nextAudio=setTimeout(()=>q.play(firstClip),700);},{once:true});
    this.addEventListener('error',e=>record('browser-speech-error',{code:e.error}),{once:true});
    this.addEventListener('end',()=>mock.getTracks().forEach(t=>t.stop()),{once:true});
    return originalRecognition.call(this,mock.getAudioTracks()[0]);
  };
  const originalPeer=window.RTCPeerConnection;
  const OriginalAudio=window.Audio;
  window.Audio=class extends OriginalAudio { constructor(...args){super(...args);this.muted=true;} };
  window.RTCPeerConnection = class extends originalPeer {
    constructor(...args){super(...args);const t=setInterval(async()=>{if(this.connectionState==='closed'||!active){clearInterval(t);return;}try{for(const s of (await this.getStats()).values()){if(s.kind!=='audio')continue;if(s.type==='outbound-rtp')q.packetCounts.sent=Math.max(q.packetCounts.sent,s.packetsSent||0);if(s.type==='inbound-rtp'){q.packetCounts.received=Math.max(q.packetCounts.received,s.packetsReceived||0);q.packetCounts.inboundEnergy=Math.max(q.packetCounts.inboundEnergy,s.totalAudioEnergy||0);}}}catch{}},450);}
    createDataChannel(...args){const dc=super.createDataChannel(...args);const actualSend=dc.send.bind(dc);dc.send=(body)=>{try{const out=JSON.parse(body);if(out.content?.startsWith('Read-only screen state.')){const payload=JSON.parse(out.content.split('\n')[1]);q.maps.push({ms:time(),highlights:payload.highlights});}if(out.type.includes('append'))record('client.'+out.type,{id:out.delegation_id||null,content:String(out.content||'').slice(0,200)});}catch{}return actualSend(body);};dc.addEventListener('message',({data})=>{const e=JSON.parse(data);if(e.type==='session.started'){record('live-started');if(firstClip)nextAudio=setTimeout(()=>q.play(firstClip),750);}else if(e.type==='session.closed'){record('live-closed',{usage:e.usage});}else if(e.type?.includes('transcript.delta'))record(e.type,{delta:e.delta});else if(e.type==='session.delegation.created')record('delegation',{id:e.delegation?.id||e.delegation_id||e.item?.id||e.id||null});else if(e.type==='error')q.errors.push(e.error?.code||'error');});return dc;}
  };
  const originalFetch=window.fetch;
  window.fetch=async function(input,init){const path=typeof input==='string'?input:input.url,t=time();const res=await originalFetch.call(this,input,init);
    if(path==='/api/observe'){const payload=JSON.parse(init.body),out=await res.clone().json();q.routing.push({ms:time(),duration:time()-t,role:payload.latest.role,text:payload.latest.text,final:payload.final,feature:out.feature,spans:out.spans,grounding:out.grounding,model:out.model_version,needsResearch:out.needs_research,router:out.router,localizer:out.localizer,status:res.status});}
    if(path==='/api/research'){const out=await res.clone().json();q.research.push({ms:time(),duration:time()-t,status:res.status,protein_id:out.protein_id,spans:out.spans,source:out.uniprot,rcsb:out.rcsb,summary:out.summary});}
    if(path==='/api/transcribe'){const out=await res.clone().json();q.transcriptions.push({ms:time(),duration:time()-t,text:out.text,error:out.error,status:res.status});}
    return res;
  };
  const studio=document.querySelector('.studio');let last=null;
  const changes=new MutationObserver(()=>{const site=studio.dataset.feature||null;if(last!==site){last=site;q.changes.push({ms:time(),site});}});changes.observe(studio,{attributes:true,attributeFilter:['data-feature']});
  if(studio.dataset.protein!==protein)document.querySelector(`button[data-protein="${protein}"]`).click();if(!keepSelection && studio.dataset.feature)$('reset').click();
  document.querySelector(`button[data-mode="${mode}"]`).click();
  q.stop=()=>{if(studio.dataset.voiceState!=='off')$('microphone').click();};
  q.release=()=>{q.stop();active=false;clearTimeout(nextAudio);changes.disconnect();tracks.forEach(t=>t.stop());window.fetch=originalFetch;window.RTCPeerConnection=originalPeer;window.Audio=OriginalAudio;navigator.mediaDevices.getUserMedia=originalGet;if(R&&originalRecognition)R.prototype.start=originalRecognition;};
  window.residueVoiceTest=q;$('microphone').click();return {started:true,mode,protein};
};
