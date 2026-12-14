const hasAudio=f=>f.acodec&&f.acodec!=='none';
const language=f=>f.language&&f.language!=='und'?f.language.toLowerCase():undefined;

function originalTracks(info){
  // yt-dlp's YouTube extractor uses 10 for original and 5 for default (possibly dubbed).
  const tracks=(info?.formats||[]).filter(hasAudio);
  const clean=tracks.filter(f=>f.language_preference!==-10&&!/-desc$/i.test(f.language)&&
    !/\b(?:dub|dubbed|dubbing|descriptive|audio description)\b/i.test(f.format_note));
  const marked=clean.filter(f=>f.language_preference===10||/\boriginal\b/i.test(f.format_note));
  if(marked.length)return new Set(marked);
  if(info?.original_language)return new Set(clean.filter(f=>language(f)===info.original_language.toLowerCase()));
  // Single-language uploads often have no marker. info.language can be the viewer's default.
  const languages=new Set(clean.map(language).filter(Boolean));
  if(languages.size>1||(tracks.length&&!clean.length))
    throw Object.assign(new Error('Не удалось определить оригинальную дорожку YouTube. Дубляж не скачан.'),{status:400});
  return new Set(languages.size?clean.filter(language):clean);
}

// Only server-selected IDs ever reach yt-dlp. A portrait video's short side is its resolution.
export function youtubeFormats(info){
  const original=originalTracks(info);
  const formats=(info?.formats||[]).filter(f=>!f.has_drm&&f.format_id&&/^[\w.-]+$/.test(f.format_id)&&
    ['https','m3u8_native','m3u8'].includes(f.protocol)&&/^https:\/\//.test(f.url));
  const rankAudio=f=>(/\bdrc\b/i.test(f.format_note)?0:1000000)+(f.acodec.startsWith('mp4a')?100000:0)+
    (f.protocol==='https'?10000:0)+(f.abr||0);
  const audio=formats.filter(f=>original.has(f)&&f.vcodec==='none'&&/^(mp4a|opus)/.test(f.acodec))
    .sort((a,b)=>rankAudio(b)-rankAudio(a))[0];
  const choices=new Map();
  for(const f of formats){
    if(!/^(avc|vp0?9|av01|hvc|hev)/.test(f.vcodec)||f.dynamic_range&&f.dynamic_range!=='SDR')continue;
    const height=Math.min(f.height,f.width);
    if(!Number.isInteger(height)||height<1||height>4320)continue;
    const sound=f.acodec==='none'?audio:f;
    if(!original.has(sound))continue;
    const encodeVideo=!f.vcodec.startsWith('avc'),encodeAudio=!sound.acodec.startsWith('mp4a')||sound.audio_channels>2;
    const rank=(!encodeVideo?10000:0)+(f.protocol==='https'?1000:0)+(!encodeAudio?300:0)+(f.fps||0);
    if(choices.get(height)?.rank>=rank)continue;
    choices.set(height,{height,rank,encodeVideo,encodeAudio,language:language(sound),
      format:f.format_id+(sound===f?'':'+'+sound.format_id)});
  }
  return choices;
}

export function youtubeChoices(id,info){
  if(info?.id!==id||info.is_live||['is_live','is_upcoming'].includes(info.live_status))
    throw Object.assign(new Error('Нужна ссылка на доступную запись YouTube.'),{status:400});
  const choices=youtubeFormats(info);
  if(!choices.size)throw Object.assign(new Error('Не нашлось подходящего видео с оригинальным звуком.'),{status:400});
  return choices;
}

// Reuse the extraction only on the host. Signed stream URLs never enter a room snapshot.
export function formatCache(probe){
  const cache=new Map(),pending=new Map();
  async function get(id){
    const entry=cache.get(id);
    if(entry?.expires>Date.now())return entry;
    if(pending.has(id))return pending.get(id).promise;
    if(pending.size>=2)throw Object.assign(new Error('Подожди завершения проверки другой ссылки.'),{status:429});
    const controller=new AbortController();
    const promise=Promise.resolve().then(()=>probe(id,controller.signal)).then(info=>{
      controller.signal.throwIfAborted();
      const choices=youtubeChoices(id,info);
      const entry={choices,info,expires:Date.now()+5*60000};
      cache.delete(id);
      if(cache.size>=6)cache.delete(cache.keys().next().value);
      cache.set(id,entry);
      return entry;
    }).finally(()=>pending.delete(id));
    pending.set(id,{controller,promise});
    return promise;
  }
  return {get,close(){for(const p of pending.values())p.controller.abort();cache.clear();}};
}
